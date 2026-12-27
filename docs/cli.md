# SWARM command reference

Every command SWARM ships, in one place: the **`swarm` operator CLI** (stack
lifecycle, config, users, workers, project membership, board webhooks) and the
**`npm run` scripts** that run the host processes (API, worker, dashboard) and the
database/queue/test tooling.

This document is the human-readable mirror of the CLI's own `--help` output and
the `package.json` scripts — it stays in lock-step with them (see
[`ai/RULES.md` §1/§7](../ai/RULES.md)). For config *options* (env vars,
`swarm.config.json` fields) see [`configuration.md`](./configuration.md); for
operator workflows see [`operations.md`](./operations.md).

---

## Invoking the CLI

The `swarm` CLI is a small operator dispatcher (`src/cli/index.ts`). Two ways to
call it:

```bash
npm run swarm -- <command> [options]   # from source (loads .env if present)
swarm <command> [options]              # global binary, after `npm run build`
```

`npm run swarm -- …` runs it straight from TypeScript via `tsx`, loading `.env`
when present. The `--` separates npm's own args from the ones passed to the CLI —
it is required.

**Environment.** Commands that touch the database (`config`, `users`, `members`,
`identities`, `queue`, `run reset`, `worktrees`, `pm`) need `DATABASE_URL` (and
some also `REDIS_URL`) in the environment; `pm webhook` additionally needs
`WEBHOOK_CALLBACK_BASE_URL`. `run:worker` is one of the few that needs **no**
`DATABASE_URL` — it reads a host-local file and starts the DB-free daemon. So is
`login`, which needs `SWARM_CONTROL_PLANE_URL` instead: it authenticates over the
network rather than reaching Postgres, which is what makes it usable off the
control-plane host. **So is `workers`, since issue #800** — every one of its
subcommands calls the control plane's operator API over that same
`SWARM_CONTROL_PLANE_URL`, authenticated by a `swarm login` session, so onboarding
a machine no longer needs a database on the machine being onboarded. **So are
`run list`, `run show` and `run logs`, since issue #1182** — they read runs over
the same operator API and session, while `run reset` stays database-backed.
`npm run swarm -- …` and the dedicated npm
wrappers (`db:seed`, `queue:clear`, `worktrees:prune`) load `.env` for you;
invoking the global `swarm` binary directly requires those vars to be exported —
except `SWARM_CONTROL_PLANE_URL`, which every command resolves itself.

**Which installation a command talks to** (issue #1214). Every command that needs
`SWARM_CONTROL_PLANE_URL` — `login`, every `workers` subcommand, `run list/show/logs`
— resolves it by the same rule, and the first non-empty value wins:

1. `--control-plane-url <url>`, on the commands that take it (`login`,
   `workers setup`, `workers register-and-enroll`);
2. `SWARM_CONTROL_PLANE_URL` in the environment;
3. `SWARM_CONTROL_PLANE_URL` in this SWARM checkout's `.env`, read with Node's own
   `.env` parser (the last assignment wins, as it does for the daemon).

The worker daemon follows the same rule: it takes no flag, and Node's
`--env-file-if-exists` lets the environment win over `.env`. So `swarm workers list`
right after a `swarm login` that left the URL in `.env` reaches the same
installation with nothing exported, and an exported URL is never silently
overridden by `.env`. Writing `.env` is separate from reading it: the URL is
appended only when the file carries no assignment. When the resolved URL differs
from one already there, `swarm login` **warns**, naming both, and signs in to the
resolved one; `workers setup` and `register-and-enroll` **refuse**, because the
worker they register is started by a daemon that reads only `.env` (under launchd,
nothing else) and would connect to the other installation. Errors that depend on
the installation — not signed in, an expired or rejected session, a failed login,
an unreachable control plane — name the URL they used.

**A profile-based worker names its own installation** (issue #1296). A `workers`
subcommand that acts on one `<worker-id>` — `drain`, `undrain`, `update
<worker-id>`, `set-cli`, `set-scm-credential`, `remove`, `sweep-worktrees`,
`enroll`, `update-enrollment`, `approve`, `consent` — first looks for that worker's
profile on this machine (`~/.swarm/workers/<worker-id>/profile.json`, written by
[`workers setup --profile`](#swarm-workers)). When there is one, its control-plane
URL is used and `.env` is not held against it; the session is the one cached for
that URL, and a missing one says to run `swarm login --control-plane-url <that URL>`.
An exported `SWARM_CONTROL_PLANE_URL` that names a different installation is refused,
naming both URLs, rather than either winning silently. The copy of `.env` that `npm
run swarm --` loads into the environment (`node --env-file-if-exists=.env`) is not an
export: an environment value equal to this checkout's `.env` assignment is ignored
here, so a profile worker of another installation can be managed from any clone. With no profile for the
worker, the rule above applies unchanged; commands that act on no one worker
(`list`, `sweeps`, `update --all`, `request-update`) always use it.

Run `swarm --help`, or `swarm <command> --help` on the multi-subcommand commands
(`config`, `queue`, `run`, `users`, `members`, `identities`, `workers`, `pm`), to
print the authoritative usage.

---

## Operator CLI — `swarm`

| Command | Purpose |
| --- | --- |
| [`init`](#swarm-init) | Bootstrap local config (`.env` + `swarm.config.json`) |
| [`config apply`](#swarm-config) | Load `swarm.config.json` into Postgres (projects + credentials) |
| [`start`](#swarm-start) | Start the local stack (postgres, redis, router) |
| [`stop`](#swarm-stop) | Stop the stack (optionally drop its volumes) |
| [`status`](#swarm-status) | Show container states and probe the router's health |
| [`logs`](#swarm-logs) | Tail stack logs |
| [`queue clear`](#swarm-queue) | Cancel all pending queue work |
| [`run reset`](#swarm-run) | Reset a wedged run and restart its phase (last resort) |
| [`run list\|show\|logs`](#swarm-run) | Read runs, one run's detail, and its logs over the control plane |
| [`run:worker`](#swarm-runworker) | Start this checkout's registered worker (credential from the local cache) |
| [`login`](#swarm-login) | Sign this CLI in to the control plane over the network |
| [`users`](#swarm-users) | Manage SWARM users and the installation admin |
| [`members`](#swarm-members) | Manage project membership |
| [`identities`](#swarm-identities) | Link a user to the handles they own on a provider |
| [`workers`](#swarm-workers) | Register and manage local workers |
| [`worktrees prune`](#swarm-worktrees) | Prune stale per-task worktrees |
| [`pm webhook`](#swarm-pm) | Register/list/delete a project's Trello board webhook |

> The worker runs on the host, outside Docker Compose (it needs the developer's
> PATH/auth for git and the agent CLIs), and this CLI does not supervise it. On the
> machine that registered it, [`swarm run:worker`](#swarm-runworker) starts the
> worker registered for the current directory; anywhere else, start it with
> `npm run dev:worker` and explicit env vars (see
> [Process & dev scripts](#process--dev-scripts-npm-run)).

### `swarm init`

```bash
swarm init
```

Bootstrap the two pieces of local config a developer needs before starting the
stack: `.env` (copied from `.env.docker.example`) and `swarm.config.json` (the
project config). Both are created **only when absent** — `init` never clobbers an
edited config; if `swarm.config.json` already exists it is validated instead, so
a re-run is a cheap "is my config still well-formed?" check.

### `swarm config`

```bash
swarm config apply [--config <path>]
```

- **`apply`** — upsert the config's projects and referenced credentials into the
  DB. Credential *values* are read from the environment by the reference (env-var
  key) named in each project's `credentials` block; a reference whose env var is
  unset is skipped with a warning, not written. A reference named only by a
  `webhookSecret` role is never read from the environment at all (issue #900) —
  that secret must match the one set on that project's own webhook, so it is
  entered per project in the dashboard; each one held back is named in a warning,
  and the command still exits 0.
- **`--config <path>`** — path to the config file (default:
  `<repo-root>/swarm.config.json`).

Wrapper: `npm run db:seed`.

### `swarm start`

```bash
swarm start [--build]
```

Bring up the local stack (postgres, redis, router) via Docker Compose. `--build`
rebuilds images first. The worker is intentionally not started (it runs on the
host).

Finishes with a **worker-readiness** check (issue #552): every deployment
dispatches to a registered, enrolled worker, so an unset `SWARM_WORKER_CREDENTIAL`
— or one matching no registered worker — is reported together with the
`swarm workers register` / `swarm workers enroll` commands that fix it. Advice
only: it never changes the exit code, and a database this command cannot reach
leaves the check silent rather than guessing.

### `swarm stop`

```bash
swarm stop [-v | --volumes]
```

Tear down the stack. By default the postgres/redis volumes are **preserved** (so
project config and run history survive a restart); `--volumes`/`-v` drops them
for a clean slate.

### `swarm status`

```bash
swarm status
```

A quick health snapshot: the stack's container states (`docker compose ps`) plus
a probe of the router's `/health` endpoint on the published host port
(`ROUTER_PORT`, default 3100). The worker's process isn't shown (it runs on the
host), but the same worker-readiness check `swarm start` performs is — a healthy
stack with no registered worker is the one failure the container states hide.

### `swarm logs`

```bash
swarm logs [service] [-f | --follow]
```

Tail the stack's container logs. An optional service name (`postgres`, `redis`,
`router`) scopes it to one container; `--follow`/`-f` streams new lines until
interrupted.

### `swarm queue`

```bash
swarm queue clear
```

- **`clear`** — cancel every waiting dispatch (pending, capacity-blocked, and
  retry-scheduled — the canonical durable queue) and drain their queued wake-ups
  plus any legacy Redis jobs. Cancelled dispatches can never be resurrected by a
  retry, slot release, or reconciliation. **Active (running) work is not touched**
  — stop the worker first if nothing should start while clearing.

Requires `DATABASE_URL` and `REDIS_URL`. Wrapper: `npm run queue:clear`.

### `swarm run`

```bash
swarm run list [--project <id>] [--status <status>] [--phase <phase>] \
               [--since <window>] [--limit <n>] [--offset <n>] [--json]
swarm run show <runId> [--json]
swarm run logs <runId> [--json]
swarm run reset <runId>
```

**Reading runs** (issue #1182). `list`, `show` and `logs` call the control plane's
operator API with your cached [`swarm login`](#swarm-login) session, so they need
`SWARM_CONTROL_PLANE_URL` and **no** `DATABASE_URL` — which makes them the way to
diagnose runs from a terminal, a script or an assistant session on an installation
with no shell on the host (the VPS behind Caddy). They are the dashboard's own run
reads (`runs.list`, `runs.getById`, `runs.getLogs`, `runs.getOutput`), with the
dashboard's own authorization: you see what the dashboard shows you, no more — the
runs of projects you are a member of, or every run as an instance admin, and a run
in a project you do not belong to answers exactly like an unknown id. Nothing here
writes; recovering a run stays `reset` or the dashboard.

- **`list`** — recent runs, newest first, one tab-separated line each: started,
  status, phase, project, run id, subject (work item, pull request or task), and
  the first line of the run's headline. A run an operator stopped on purpose —
  Terminate, a move to Backlog, or a queued phase a board move retired — is
  listed as `cancelled`, the dashboard's **Canceled** (issue #1482); `--status
  failed` still matches it, because `failed` is the status it is stored as.
  Filters: `--project <id>`, `--status`
  (`running`, `completed`, `failed`, `deferred`, `checkpointed`), `--phase` (the
  six pipeline phases, or `worker-update`), and `--since` — a window counted back
  from now (`30m`, `24h`, `7d`) or an ISO 8601 timestamp. `--limit` is 1–200
  (default 50); when more runs match, a footer names the next `--offset`.
- **`show`** — one run's detail: project, phase, status (`cancelled (<origin>)`
  for a canceled run, e.g. `cancelled (board-move)`), timing, the worker and
  agent that ran it, its work item and pull request, the full **headline**, and
  the **cause** and **recovery** the dashboard's failure callout shows.
- **`logs`** — the run's agent output in order (every page of it, with a warning
  when it was cut at the retention cap), then its captured stdout and stderr.

`--json` on any of the three prints the control plane's payload instead —
`logs --json` prints one `{ output, logs }` document — so scripts read the same
fields the dashboard does. A bad flag or run id exits **1** before anything is
sent; a refusal or an unreachable control plane prints the server's message and
exits **1**; a missing session says to run `swarm login`.

- **`reset`** — the last-resort recovery for a single **wedged** run: one whose
  dispatch, Redis cancellation flag, worktree lease, and recovery record disagree
  badly enough that neither "Retry now" nor "Terminate" can move it. It performs
  one sequence and prints one line per step:
  1. **agent** — for a run still marked `running`, records the same cancellation
     "Terminate" records (which the router turns into a `task-cancel` frame to the
     worker executing the run) and waits, bounded, for the row to leave `running`
     before anything below is torn down (issue #745). Prints nothing for a run that
     had no agent to stop, and warns — without stopping — when the stop was asked
     for and never confirmed within the wait;
  2. **dispatch** — cancels the run's active dispatch (`none` when there wasn't
     one, `a dispatch a worker had already claimed was cancelled` when one had been
     picked up);
  3. **cancellation flag** — clears the Redis user-termination flag, or the worker
     would kill the fresh attempt at its start-check;
  4. **checkout** — settles the checkout and worktree lease **on this host**,
     discarding uncommitted changes and unpushed commits and releasing a *stale*
     lease no live run owns (the marker a wedged run leaves behind). Reports
     `removed`, `retained` with its reason (`uncommitted changes`,
     `unpushed commits`, a lease held by another live run), or
     `none on this host` — which says the checkout is settled by whichever worker
     holds it, not that there was nothing to remove. A reset never keeps a checkout
     for a saved agent session — restarting from scratch is the point of it. A
     teardown that *throws* is reported and stepped over rather than stopping the
     reset, since the checkout in the way may not even be on this host;
  5. **restart intent** — what the *restart* will do (issue #592): the worker that
     runs it discards any checkout of the task it holds — dirty and unpushed work
     included;
  6. **recovery record** — clears it plus any captured session id. When the run was
     preserved on a worker, the `preserved work` line names that worker and a
     `preserved checkout` line follows (issue #1402): `pending removal on worker …`
     — the reset asked that worker to discard the checkout, which it does now if it
     is connected or when it next reconnects, since the restart may run elsewhere —
     or `still on worker …` with the reason the request could not be recorded;
  7. **restarted** — re-dispatches the phase from scratch and prints the new
     dispatch id. A run that cannot be re-dispatched at all — no stored job
     payload, or a project that no longer exists — prints `not restarted` with the
     reason instead: everything above still happened and the run was settled as
     `failed`, so it ends idle rather than wedged. That is a normal exit **0**.

**A reset always discards and never refuses** (issue #744). There is no `--force`:
it cancels a dispatch a worker claimed a moment ago, removes the checkout with any
uncommitted changes and unpushed commits — permanently, and on whichever worker
holds it, since the discard travels there as the restart's recovery intent rather
than being performed here — and resets a run still marked `running` without it
being terminated first. It prints a warning before acting. **It also stops an
agent process that dispatch already spawned** (issue #745), over the same
cancellation Terminate uses, and waits for the run to leave `running` before it
tears the checkout down — so there is no "terminate, then reset" to do, and that
attempt's uncommitted work is lost along with the checkout. An agent that never
confirms the stop is reported and the restart happens anyway: a reset still never
refuses.

Only two answers are not a restart, and neither leaves the run un-reset: an
unknown run id, and a reset that is already under way (a concurrent reset or
retry already created the run's dispatch). Both print the refusal and exit **1**
without a second dispatch. A failure part-way through leaves the run
terminal-and-idle — exactly the state a second `swarm run reset` retries from.

`reset` requires `DATABASE_URL` and `REDIS_URL`. Works with the worker **and** the API
stopped — it goes straight to Postgres and Redis, which is the point: the same
action exists in the dashboard (a run's "Reset & restart" button), and this is how
you reach it when the services that serve it are down.

**It can be run from anywhere** (issue #592). Step 3 inspects and removes a
checkout on *this* machine's disk; a checkout on another worker is settled by that
worker when it provisions the restart, following the discard intent step 5
reports — and a checkout preserved on a worker the restart does not go back to is
discarded by that worker on the reset's own request (issue #1402). Running it on the host that owns the worktree still settles that checkout
one step sooner, but it is no longer required to free a wedged one.

### `swarm run:worker`

```bash
swarm run:worker
```

Start **this checkout's** registered worker (issue #788) — the daemon
`npm run dev:worker` runs, with its two host-local values supplied for you:
`SWARM_WORKER_REPO_ROOT` is the directory where you invoked the command, and `SWARM_WORKER_CREDENTIAL`
comes out of the per-checkout cache `swarm workers register` /
`register-and-enroll` wrote on this machine. Nothing is printed and nothing has to
be pasted; the command names the worker id and the checkout, never the credential.
For `npm run swarm -- run:worker`, npm exposes that directory through `INIT_CWD`;
the global `swarm run:worker` form uses its current directory. Both forms therefore
select the same checkout you invoked them from.

A worker serving **more than one repository** (issue #1059) is started the same
way, from its **primary** checkout — the one it was registered in. Every extra
checkout recorded with `workers register --extra-checkout` or
[`workers add-checkout`](#swarm-workers) follows it in `SWARM_WORKER_REPO_ROOT`,
`path.delimiter`-separated (`:` on macOS/Linux), and the start line names each one.
An extra checkout has no cache entry of its own, so this command run *in* one
gets the "no worker registered" refusal — start the worker from its primary
checkout.

`SWARM_CONTROL_PLANE_URL` comes from the SWARM installation's own `.env` unless the
environment exports one, which wins (issue #1214's precedence). So a second SWARM
clone on the same machine reaches its own installation through its own `.env`
with nothing exported — but not from a shell that exports the first
installation's URL (issue #1215).

A checkout served only by a **profile-based worker** (issue #1296,
[`workers setup --profile`](#swarm-workers)) has no cache entry, and is refused
with exit 1 naming the command that starts that worker instead:
`swarm-launcher run <worker-id>`.

This is an **additional** start path, not a replacement. It is for the case where
the machine that registered the worker is the machine running it; for a remote
machine, a process supervisor, or anything else, keep using `npm run dev:worker`
with both variables set explicitly — that path is unchanged.

It adds no supervision and no daemonizing: the worker stays a foreground,
operator-owned process and this command exits with its exit code. It also adds no
locking — the daemon takes the checkout lock itself, so a second `run:worker` in
the same checkout is refused by that lock exactly as a second `dev:worker` is.

On macOS, `swarm-worker-agent` (shipped in this package's `bin`, see
[`docs/launchd-worker-autostart.md`](./launchd-worker-autostart.md)) wraps this
command in a per-checkout launchd agent, so the machine keeps a worker running
from login without a terminal tab. It is a wrapper, not a second launcher: the
daemon, the env contract and that same checkout lock are unchanged.

A checkout with no cache entry gets an actionable refusal naming the checkout and
both remedies (register here, or start the daemon yourself), never a raw
file-not-found; an entry that exists but cannot be read is reported separately,
naming the file. A git *worktree* has its own realpath and so its own key — it has
no entry and gets the first message, which is correct: the daemon runs against the
main checkout.

Needs **no** `DATABASE_URL` — the launcher reads a host-local file and the daemon
is DB-free. The SWARM installation's own `.env` still supplies
`SWARM_CONTROL_PLANE_URL`; the two variables injected here take precedence over
any stale copies of them there.

### `swarm login`

```bash
swarm login [--identifier <id>] [--control-plane-url <url>]
swarm login --status
swarm login --logout
```

Authenticate **this machine's operator CLI** to the control plane over the network
(issue #798). Every other database-touching `swarm` command reaches Postgres
directly, which is only possible on the control-plane host; this one is the
opposite by design — it holds **no** `DATABASE_URL` and talks to the router's
`/operator/session` routes over `SWARM_CONTROL_PLANE_URL`, exactly as the worker
daemon does. That is what makes it usable from a machine that is not the control
plane.

- **`swarm login`** — prompts for an identifier (echoed; it is not a secret) and a
  password (never echoed), authenticates against the control plane, verifies the
  session it was issued, and caches the opaque token locally. `--control-plane-url
  <url>` names the installation — overriding the environment and `.env`
  (see "Which installation a command talks to" under
  [Invoking the CLI](#invoking-the-cli)) — and writes
  `SWARM_CONTROL_PLANE_URL` into this checkout's `.env` when it carries none — the
  same idempotent bootstrap [`workers register-and-enroll`](#swarm-workers)
  performs, and needed here because this is the *first* command a machine being
  onboarded runs, before that one has written anything. An existing assignment is
  never rewritten, so the flag is a once-per-machine affair; when the flag or the
  environment names a different installation than `.env`, login warns, naming both,
  and signs in to the one it was asked for. A rejected password names the
  installation it was checked against. When stdin is a
  **pipe** the password is read from it, so `--identifier <id>` is then required —
  stdin is already spoken for.
- **`--status`** — reports who the cached token resolves to by *asking* the control
  plane, not by decoding a token it cannot read. Exits non-zero when nothing is
  cached, when the entry is unreadable, and when the control plane rejects the
  token (expired or revoked).
- **`--logout`** — revokes the session server-side and deletes the local copy. The
  local copy goes **either way**; if the revocation was not confirmed the command
  says so and exits non-zero, because the token stays live on the control plane
  until it expires.

The password is never accepted as an argument (it would reach the shell history
and `ps`), and **neither secret is ever printed, logged, or placed in a URL** — a
successful login names the identifier the control plane resolved and the *path* the
token was written to.

**Where the token is cached.**
`~/.swarm/operator-sessions/<sha256 of the normalised control-plane URL>/session.json`,
`700` on the directory and `600` on the file — the same host-local convention and
owner-only expectation as the per-checkout worker credential cache
([`run:worker`](#swarm-runworker)). Keying on the URL rather than on a checkout is
what lets one machine hold sessions for several installations at once.

**A `swarm login` is an ordinary session**, an existing `user_sessions` row with no
new credential type, table, or hashing behind it. It therefore lasts
`SWARM_SESSION_TTL_HOURS` (7 days by default, see
[`configuration.md`](./configuration.md)), and re-running `swarm login` is the
renewal path.

**A single-user installation is not exempt.** `SWARM_SINGLE_USER_MODE` lets the
API server resolve a passwordless `localhost-admin` for every request precisely
because that server binds `127.0.0.1`; the router is internet-reachable through the
tunnel, so honouring the same flag there would be an open door for anyone who found
the URL. These routes deliberately ignore it. Set a password once and sign in like
anyone else:

```bash
swarm users set-password localhost-admin
swarm login --identifier localhost-admin
```

**What the token authorises.** Since issue #799 the router also serves the
`swarm workers` operations at `/operator/trpc/*`, authenticated by this bearer — a
deliberate strict subset of the dashboard's tRPC router (the `workers` namespace
alone, never `appRouter`), because the router is the internet-exposed process. No
procedure's authorization is relaxed for being reached that way: the same
installation-admin, strict-ownership and project-membership rules apply as in the
dashboard, and `SWARM_SINGLE_USER_MODE` is ignored there too. Since issue #800
that API is what **every [`swarm workers`](#swarm-workers) subcommand calls**, so
`swarm login` is now the prerequisite for the whole command group and none of it
needs a `DATABASE_URL` any more.

Since issue #1182 the same API also carries a **read-only** `runs` namespace — the
dashboard's `runs.list`, `runs.getById`, `runs.getLogs` and `runs.getOutput`,
mounted verbatim with their authorization — which is what
[`swarm run list|show|logs`](#swarm-run) calls. No run mutation (reset, retry,
terminate) is served there, and neither are projects, credentials, settings or
users.

### `swarm users`

```bash
swarm users add <identifier> [--name <displayName>] [--admin]
swarm users list
swarm users grant-admin <identifier>
swarm users revoke-admin <identifier>
swarm users set-password <identifier>
```

- **`add`** — create a user with the given login handle (username/email).
  `--name` sets the display name (defaults to the identifier); `--admin`
  designates the user an installation admin.
- **`list`** — list all users, one per line.
- **`grant-admin` / `revoke-admin`** — add/remove a user's installation-admin role.
- **`set-password`** — set a user's dashboard login password. Prompts (no echo)
  on a TTY, otherwise reads the password from stdin. Never logs it.

Requires `DATABASE_URL`. Creating the first admin + password is how you get a
dashboard login from a shell (the first admin can also come from the one-time
`/setup` link). Installation admins can also create users, issue single-use
password links (a first password or a reset) and grant or revoke installation
admin under the dashboard's **Settings → Users**, with no shell (issue #1151,
[`MANUAL.md`](./MANUAL.md#quick-start-beyond-the-readme)). There is still no
self-signup: every account is created by an installation admin. Unlike the
dashboard, `revoke-admin` here does not refuse the last installation admin.

### `swarm members`

```bash
swarm members add <project-id> <user-identifier> [--role <role>]
swarm members list <project-id>
swarm members set-role <project-id> <user-identifier> --role <role>
swarm members remove <project-id> <user-identifier>
```

Manage who belongs to a project and in what role. `--role` is one of
`projectAdmin | member | contributor` (default: `member`). Roles, most to least
privileged: **projectAdmin** (administer) > **member** (write) > **contributor**
(read). Requires `DATABASE_URL`. Membership is enforced by every project-keyed
tRPC procedure (`src/api/authz.ts`).

Since issue #805 the same four operations are also reachable over the API, as the
`members` tRPC router (`members.list`/`add`/`setRole`/`remove`), each gated at
`projectAdmin` — and since issue #806 they have a screen: the project detail
page's **Members** tab (`/projects/$projectId?tab=members`), so a project
administrator manages the roster without shell access to the host. This CLI is unchanged and stays the `DATABASE_URL`-side path,
which is how you seed the *first* administrator of a project you did not create.

### `swarm identities`

```bash
swarm identities link --user <identifier> --provider <provider> --handle <handle>
swarm identities unlink --provider <provider> --handle <handle>
swarm identities list [--user <identifier>]
```

Link a SWARM user to the handles they own on a provider (e.g. a GitHub login), so
assignee resolution can route an assigned item to its assignee's own workers.
`<provider>` is the project's PM type, and `<handle>` is the id that provider
reports for an assignee:

- `github-projects` — the GitHub login.
- `jira` — the Atlassian **accountId**, not the email or display name (issue
  #1166). Find it in the profile URL `https://<site>/jira/people/<accountId>`, or
  with `GET /rest/api/3/user/search?query=<email>`. Links recorded earlier on an
  email or display name no longer match — see
  [Failure diagnosis](./MANUAL.md#failure-diagnosis) to re-link them.
- `linear` — the display name.
- `trello` — the member username.

Provider and handle are matched case-insensitively. Re-linking the same
pair is a no-op; a handle already linked to a different user is rejected. Requires
`DATABASE_URL`. Since issue #1167 an installation admin can list, link and unlink
the same identities under the dashboard's **Settings → Users**, with no shell
([`MANUAL.md`](./MANUAL.md#quick-start-beyond-the-readme)); this CLI is unchanged.

### `swarm workers`

```bash
swarm workers setup [--project <id>] [--name <displayName>] [--cli <c1,c2,...>] [--control-plane-url <url>] [--no-autostart] [--profile]
swarm workers register <owner-identifier> --name <displayName> --cli <c1,c2,...> [--extra-checkout <path>]...
swarm workers register-and-enroll <owner-identifier> <project-id> --name <displayName> --cli <c1,c2,...> [--control-plane-url <url>] [--repo-root <path>] [--extra-checkout <path>]... [--profile]
swarm workers add-checkout <path>
swarm workers remove-checkout <path>
swarm workers list [<owner-identifier>]
swarm workers set-cli <worker-id> (--cli <c1,c2,...> | --auto)
swarm workers set-scm-credential <worker-id> <scm-provider-id>
swarm workers remove <worker-id>
swarm workers drain <worker-id>
swarm workers undrain <worker-id>
swarm workers update <worker-id> <ref>
swarm workers update --all <ref> [--wave <n>]
swarm workers update --status
swarm workers request-update <ref>
swarm workers sweep-worktrees <worker-id>
swarm workers sweeps
swarm workers enroll <worker-id> <project-id> --cli <c1,c2,...> [--concurrency <n>] [--active] [--consent]
swarm workers update-enrollment <worker-id> <project-id> [--cli <c1,c2,...>] [--concurrency <n>]
swarm workers approve <worker-id> <project-id>
swarm workers consent <worker-id> <project-id> <on|off>
```

**Requires `SWARM_CONTROL_PLANE_URL` (exported, or in this checkout's `.env`) and a
[`swarm login`](#swarm-login) session —
and no `DATABASE_URL`** (issue #800). Every subcommand but `add-checkout` and
`remove-checkout`, which are host-local (below), calls the control plane's
operator API (`/operator/trpc/*`) over the network, exactly as the worker daemon
calls the transport, so the whole group runs from the machine being onboarded
rather than only from the control-plane host. An absent or expired session is one
actionable line and exit 1 ("not signed in to `<url>` — run `swarm login`"); so is a
`SWARM_CONTROL_PLANE_URL` set neither in the environment nor in `.env`.

A refusal is reported in the **control plane's own words**. The procedures already
name what disagrees — the capability the machine never probed, the two
repositories, the busy machine — so this command prints their message rather than
re-wording it. What it still says for itself is what it checks before calling:
the arguments, the `--cli` list, the SCM provider id, an empty secret, a worker id
that is not a uuid, and which enrollment a `(worker, project)` pair names.

**Four things narrowed when the command group moved onto that API**, because the
tRPC layer enforces ownership the direct-DB CLI never did. All four are intended:

1. **`set-scm-credential` is owner-only.** `workers.scmCredentials.set` is strictly
   owner-only by design, with no `instanceAdmin` override — so you must
   `swarm login` **as the worker's owner**. That is the intended onboarding shape
   (you are standing on your own new machine, signed in as yourself). The
   capability this loses is an installation admin storing a credential *on somebody
   else's* machine from the control-plane host; widening it would be its own issue.
   That secret is also **verified against the provider before it is stored** now,
   and the account it resolved to is named back — a value that resolves to no
   account is refused with nothing written.
2. **`remove` is the owner's or an installation administrator's, and refuses a busy
   worker.** It was strictly owner-only until issue #1413 let an `instanceAdmin`
   retire somebody else's machine (one that is gone, with its owner not around to
   clean up); anyone else still gets `Worker with ID "…" not found`.
   `workers.remove` blocks while the machine is executing a run — on the
   administrator's path as on the owner's — and its `CONFLICT` message is surfaced
   as-is. The unconditional delete this command used to be — documented as the
   escape hatch for a stuck machine — is gone; stop the run first.
3. **`list` is an installation-admin read unless it names your own handle.** With
   your own login handle it is served by `workers.listMine` and needs nothing but a
   session. Without an identifier, or with somebody else's, it is the
   installation-wide roster (`workers.list`), which is reserved to an
   `instanceAdmin` (issue #647); an owner filter is applied client-side on the rows
   that read returns. An identifier nobody owns a visible worker under reports
   "no workers for …" rather than "no such user" — user lookup is deliberately not
   on the operator API.
4. **`consent` and `update-enrollment` are owner-only.** Both land on procedures
   gated by strict worker ownership with no `instanceAdmin` override: sharing
   consent and the execution constraints (allowed CLIs, concurrency) are the
   machine owner's own call, not an administrative one. An installation admin
   running either against somebody else's machine gets
   `Enrollment with ID "…" not found` for an enrollment that plainly exists — the
   same existence-hiding `NOT_FOUND` narrowings 1 and 2 produce. Sign in as the
   worker's owner.

**One subcommand goes deliberately the other way** (issue #922): `request-update` is
an installation administrator's, and asks every machine on the installation — other
owners' included — to move to a build. It is not an exception to the four above but
the other side of the same distinction: each of those *takes* something of the
owner's and keeps it, while this only ever asks — and asks for something bounded. The
**drain** that decides whether a machine is asked at all stays the owner's (this
command never performs one), and the request can only move a machine along the branch
its install root already tracks, from that checkout's own remote. A non-administrator running it is
refused outright rather than shown their own machines.
[`docs/onboarding-worker.md`](./onboarding-worker.md) states the rule beside #800's.
**`sweeps` is installation-wide for the same reason narrowing 3 makes `list` one**
(issue #956): it is a *read* across every owner's machines, so it is an
administrator's on #647's terms and is likewise refused rather than narrowed.

One thing also stopped being **atomic**: `enroll`'s `--active` and `--consent` are
applied as separate calls after the create (issue #784), so a refusal of either
leaves the enrollment itself in place. That is reported — the command names the
created row's status and consent, and then the approvals still outstanding —
rather than swallowed, because re-running `enroll` from there can only answer
`CONFLICT`. The two are also applied and refused **independently of each other**
(issue #901): they are separate decisions by separate people over two independent
columns, so a refused `--active` no longer costs the caller the `--consent` they
were entitled to grant, and a run refused both decisions reports both messages.

One more thing moved rather than narrowed: **`register-and-enroll` validates the
owner identifier later than it used to.** The call order is
`workers.projectScmProvider` → prompt for the secret → `workers.register`, and it
is `register` that resolves the owner. A typo'd `<owner-identifier>` therefore
costs a wasted secret entry instead of failing immediately. Nothing is written
before `register` succeeds either way, so the no-orphaned-worker guarantee below is
unchanged.

- **`register`** — register a worker for an owner (by login handle) with a display
  name and declared CLIs (`--cli`, comma-separated, one or more of
  `claude | antigravity | codex`). Registering one **for yourself** needs nothing
  beyond a session; registering one for another owner is an installation-admin act.
  **Prints a worker credential ONCE** — store it
  then (it is never printed again) and put it in `.env` as `SWARM_WORKER_CREDENTIAL`;
  the host worker authenticates its session with it at startup. It is *also* written
  to this machine's per-checkout cache, keyed to the directory where the command
  was invoked (`INIT_CWD` for `npm run swarm -- workers register …`)
  (`~/.swarm/worker-credentials/<hash>/credential.json`, issue #788), so
  [`swarm run:worker`](#swarm-runworker) can start this worker from that checkout with
  nothing to paste; the command names that file (never the value). Printing stays,
  because a remote machine or a process supervisor still needs the value. The command also
  states what registration does *not* do (issue #767): the machine has no SCM
  identity until its **operator source-control credential** is stored for the
  provider its projects use, and every dispatch to it fails until then. Its owner
  sets that at `/workers/<worker-id>` → **Operator source-control credential**, or
  with `set-scm-credential` below. `register` itself never
  asks for a token — the provider isn't known at registration time.
  **`--extra-checkout <path>`** (repeatable, issue #1059) gives the worker a further
  repository checkout on this machine, served by the same daemon. Each one is
  checked before anything is registered: it must exist, be a git checkout whose
  `origin` names a repository, differ (by realpath) from the primary checkout and
  from every other one given, and be a checkout of a repository none of the others
  is — the daemon would refuse two checkouts of one repository at startup. The
  primary checkout's own `origin` must name a repository too: alone it may have
  none, but beside another the daemon could not tell it apart and refuses to start.
  It is recorded in the primary checkout's cache entry, which is how `run:worker` finds it.
- **`setup`** — the **shortest path for a new worker**, run in the checkout it is to
  serve. It is `register-and-enroll` with its inputs defaulted rather than demanded,
  and it asks only for what nothing on the machine can know: the **project id**
  (offering the checkout's repository name, so Enter usually answers it) and the
  **operator source-control credential** (no echo, verified before it is stored, as
  below). The owner is the signed-in operator (`swarm login`), the CLIs are the ones
  the daemon would itself discover on this machine's `PATH`, and the name is
  `<owner>_<host>_<repo>`, lowercased; `--project`, `--cli` and `--name` override
  each. It then **starts the worker under the host's process supervisor** instead of
  printing a start line: on macOS it runs `swarm-worker-agent install` for the
  checkout ([`launchd-worker-autostart.md`](./launchd-worker-autostart.md)), whose
  own refusals apply unchanged. Other platforms have no autostart yet — Windows
  included — and are told to run `swarm run:worker`; `--no-autostart` stops short
  of starting it anywhere. It **refuses a checkout that already has a worker
  cached**, before asking anything, since registering again would issue a second
  worker and strand the first one's enrollments and operator credentials. The worker
  credential is cached for the checkout and, on success, not printed; if a step
  after registration fails it is printed once with the outstanding commands, exactly
  as `register-and-enroll` does, and no autostart is installed. A worker serving
  further repositories gains them afterwards with `add-checkout`.
- **`register-and-enroll`** — the **recommended one-command path for a new machine**
  (issue #786): `register` + `enroll` + `set-scm-credential` in one invocation,
  ending with the exact command that starts the daemon. It composes those three and
  relaxes none of their checks. The credential is stored **last** (issue #1220): an
  Azure DevOps PAT is organization-scoped and is verified within a repository the
  worker is enrolled on, so it can only be checked once the enrollment — even a
  pending one — exists. The store is attempted whatever the enrollment's outcome,
  so a GitHub, Bitbucket or GitLab credential, which needs no enrollment to verify,
  ends up stored on every path. **It also bootstraps the checkout it runs in**,
  which is what makes "one command for a new machine" true of a *fresh clone*: the
  SWARM checkout's `.env` must carry `SWARM_CONTROL_PLANE_URL` — the only value the
  daemon reads from it, since the worker holds no `DATABASE_URL`/`REDIS_URL` — and
  until now nothing wrote it, leaving an `echo` in a runbook as the last hand step
  of onboarding. `swarm init` cannot serve that machine: it copies
  `.env.docker.example` wholesale, `DATABASE_URL` included. So this command resolves
  the URL from `--control-plane-url`, else the environment, else `.env`, else a
  prompt on a TTY, and appends the assignment when `.env` has none — **before** anything else, because every step after it
  needs that URL (`requireOperator` included) and because the start line it prints
  at the end names a daemon that reads the same file. Two rules make it safe on a
  machine that is already onboarded, which is the normal case for a second worker:
  an existing assignment is **left untouched** and reported (so a re-run is a check,
  not an edit), and the file is only ever **appended** to — never parsed and
  rewritten, so nothing it does not understand can be lost. The two states it cannot
  settle by appending are refused for a human rather than guessed at: a
  `--control-plane-url` or exported `SWARM_CONTROL_PLANE_URL` that disagrees with the
  stored one (it names both, and says to edit `.env` by hand if the machine is
  genuinely moving installation, or to drop the flag / unset the variable) and a key
  present with an empty value. It writes a file and contacts nothing — a URL that
  parses is not yet a URL that answers, which is what the session below finds out.
  The **SCM provider is resolved from the target
  project** server-side (`workers.projectScmProvider`, which resolves it through the
  same lookup the dispatcher uses — never assumed to be GitHub), so the
  credential prompt names the provider that project actually runs on and any of
  `github | bitbucket | gitlab | azure-devops` works. That lookup is also the one place in the API
  where a refused project says *which* of the two things went wrong (issue #899):
  `Project with ID "…" not found` means no project carries that id, while
  `You are not a member of project "…"` means the id is right and the membership is
  what is missing — the message names the `swarm members add <project-id> <your login
  handle>` an instance administrator runs on the control-plane host. Everywhere else
  in the API the two stay deliberately indistinguishable. The secret is prompted for without echo on a
  TTY, otherwise read from stdin, and never printed back. The enrollment ends up
  **active with sharing consent on** — a pending, non-consenting enrollment isn't
  "ready to start", and the four separate commands remain for anyone who wants those
  two approvals kept as separate human decisions. (When you own the machine *and*
  administer the project, the enrollment already arrives that way and no extra
  approval call is made; otherwise `approve` and `consent` are applied on top. A
  refusal of either — approving is a project administrator's call, which a machine's
  owner may well not have — is reported rather than silently ignored, and since the
  enrollment itself was created, what the command prints as left to do is the step
  that did not land, not a second `workers enroll`. On a project you do not
  administer that is `workers approve` **alone**: the sharing consent this command
  was asked to grant is the machine owner's own to give, so it is recorded even
  while the approval is pending (issue #901), and the administrator's approval makes
  the machine routable with nothing further from you.)
  **The worker credential is printed
  exactly once**, in the final start-command line. It **does not start the worker**:
  that daemon is a foreground, operator-owned process, so the last line is a command
  to run on the target machine yourself (its `.env` must already carry
  `SWARM_CONTROL_PLANE_URL`). The printed `SWARM_WORKER_REPO_ROOT` defaults to the
  checkout you run the command in — `INIT_CWD` under `npm run swarm --`, the current
  directory for the global binary, exactly like `register` (issue #796). So no flag
  is needed when the machine running this command is the worker's own, which since
  issue #800 is the normal case; `--repo-root` overrides it for onboarding somebody
  else's machine, whose checkout path this one cannot know. The credential cache
  uses that same resolved checkout; it offers `swarm run:worker` only when that
  checkout exists on the machine running this command. `--extra-checkout` is taken
  and validated exactly as `register` takes it, before anything is written, and each
  one follows the primary checkout in the printed
  `SWARM_WORKER_REPO_ROOT=<primary>:<extra>…`. Because it is validated against the
  checkouts themselves, it needs the primary checkout **and** every extra one on the
  machine running this command: with a `--repo-root` that is not here, it is
  refused, and the extra checkouts are listed after the primary one in
  `SWARM_WORKER_REPO_ROOT` on the machine that holds them instead. Everything each step
  refuses is still refused, with nothing written before the refusal wherever
  that is possible: a bad `--cli`, an unknown or inaccessible project, a project whose `scm`
  resolves no provider, and an empty or aborted secret all fail **before** the worker
  is registered, so a typo never leaves an orphaned worker behind; an unknown owner,
  a duplicate display name, an unverifiable credential, a capability mismatch, and a
  repository mismatch (naming both repositories) fail exactly as `register` /
  `set-scm-credential` / `enroll` do. If a step after
  registration fails, the command prints what is left to run by hand — **in the
  order it must be run**: the enrollment steps (`workers enroll`, or `approve` /
  `consent` when the enrollment was created) before `set-scm-credential` — *and* the
  worker credential once, since that value is otherwise unrecoverable. Those
  commands, and `setup`'s start / check / retry lines, name **this installation's**
  CLI (issue #1221): bare `swarm` / `swarm-worker-agent` when that name on `PATH`
  resolves to the clone the command runs from, otherwise its absolute
  `node <clone>/bin/swarm.js` / `<clone>/bin/swarm-worker-agent` form — so a machine
  serving a second installation is never handed the other installation's command.
- **`--profile`** (on `setup` and `register-and-enroll`, issue #1296) — make a
  **profile-based** worker, which runs without a SWARM clone. It is registered,
  enrolled and credentialed exactly as without the flag, but the worker credential,
  its checkouts (primary first, `--extra-checkout` after it) and the control-plane
  URL it was registered on are written to `~/.swarm/workers/<worker-id>/profile.json`
  (directory `700`, file `600`) instead of the per-checkout credential cache, and it
  is started with `swarm-launcher run <worker-id>`, which the command ends by
  printing ([`MANUAL.md`](./MANUAL.md), "Profile-based workers"). The URL comes
  from `--control-plane-url`, else the environment, else `.env`; `.env` is **not**
  bootstrapped, and one naming a different installation is not refused, because the
  launcher's daemon reads no `.env`. The worker credential is never printed — not
  on success and not with the outstanding commands of an unfinished run — except
  when the profile itself cannot be written, when it is printed once because it is
  the only copy (and the command exits 1). It refuses, before anything is
  registered, a checkout that already has a worker in the credential cache, or that
  an existing profile already serves for the **same** installation. A profile for
  another installation may name the same checkout, but the checkout lock lets only
  one of the two workers run there at a time. A plain `setup` refuses a checkout a
  profile serves for the same installation too. `setup --profile`'s autostart
  (issue #1297) is `swarm-worker-agent install --profile <worker-id>`, whose agent
  runs `swarm-launcher run <worker-id>` — and on Windows (issue #1323) a per-user
  Task Scheduler task, managed with [`swarm-worker agent`](#swarm-worker-agent); its
  check / retry lines name the agent by `--profile <worker-id>`, and `--no-autostart`
  (or a platform with neither) ends with the `swarm-launcher run` line instead. `register-and-enroll --profile` starts nothing.
- **`add-checkout <path>`** — give an **existing** worker another repository
  checkout on this machine (issue #1059), without re-registering it — which would
  issue a new worker and lose its enrollments and stored operator credentials. Run
  it in the worker's **primary** checkout (the one `run:worker` starts it from); a
  directory with no worker registered gets the same "no worker registered for this
  checkout" refusal `run:worker` gives. `<path>` is validated exactly as
  `--extra-checkout` is (a relative one is read from where you are standing). It is
  **host-local**: it edits only that checkout's credential-cache entry, needs no
  session, and calls no control plane — checkout paths never leave the machine.
  Restart the worker afterwards (`swarm run:worker`, or `swarm-worker-agent install`
  / `update`); it declares the new repository at its next handshake, and the
  dashboard's worker detail then lists it. Enroll the worker in that repository's
  project as usual if it is not enrolled already. In the primary checkout of a
  **profile-based** worker (issue #1296) it edits that worker's profile's
  `repoRoots` instead, and the restart is `swarm-launcher run <worker-id>`; when two
  profiles (for two installations) share the primary checkout, it refuses as
  ambiguous. `remove-checkout` follows the same rules.
- **`remove-checkout <path>`** — drop one of those extra checkouts, from the
  worker's primary checkout. The path need not still exist. The primary checkout
  itself cannot be removed — that is `remove`. Host-local, and takes effect at the
  next restart, exactly like `add-checkout`.
- **`list`** — list workers (`<id>\t<displayName>\t<clis>` per line, with a trailing
  `draining` on a machine that has been taken out of the dispatch pool, and a trailing
  `unsupervised` on one whose daemon declared that nothing will start it again — so an
  update applied there would not come back, issue #997; a `supervised` or unknown
  machine is marked nothing, and `/workers/<worker-id>` states all three). With your own
  owner identifier, your machines; without one, or with somebody else's, the
  installation roster (prefixed with the owner identifier when unfiltered) — see
  narrowing 3 above. Never prints a credential.
- **`set-cli`** — replace a worker's declared CLIs by worker id, or hand it back to
  auto-discovery with `--auto`; exactly one of the two. The declaration is durable:
  unlike the CLIs a daemon probes on its own PATH, it survives the machine's next
  reconnect, and it may only *narrow* what that machine's daemon last reported. The
  machine's owner alone may do it.
- **`set-scm-credential`** — store (or rotate) this worker's **operator** credential
  for one SCM provider (`github | bitbucket | gitlab | azure-devops`) — the account every phase it
  runs against a project on that provider commits, pushes, opens pull requests and
  comments as (issue #765). One credential per `(worker, provider)`, encrypted at
  rest and resolved at dispatch, so a rotation takes effect on the next phase with no
  worker restart. The secret is prompted for without echo on a TTY and otherwise read
  from stdin — never taken as an argument (shell history, `ps`) and never printed
  back — and it is verified against the provider before anything is stored (an Azure
  DevOps PAT in the organization of an Azure DevOps project the worker is enrolled
  in, so enroll it first). The prompt
  names the kind of secret that provider expects (a GitHub personal access token, a
  Bitbucket app password, a GitLab access token, an Azure DevOps personal access
  token) in the same words the worker page's
  **Operator source-control credential** card uses, from one shared catalogue
  (`src/scm/operator-credential-copy.ts`, issue #807). A worker with none stored for
  the provider a dispatch needs fails that dispatch immediately, naming the worker
  and the provider. The control plane also
  merges, updates the branch of, and re-runs checks on a pull request this worker
  produced with it (issue #1249). It replaces the retired `SWARM_OPERATOR_GH_TOKEN`,
  which nothing reads any more. Owner-only
  (narrowing 1).
- **`remove`** — deregister a worker by worker id. The machine's owner or an
  installation administrator may do it (issue #1413), and it is refused while the
  machine is executing a run (narrowing 2) — the same procedure its dashboard
  equivalent at `/workers/<worker-id>` → **Delete worker** (issue #789, offered to the
  owner only) and the operator MCP tool `worker_remove` call. The removal
  cascades to the worker's enrollments, its operator SCM credentials and its session,
  while runs it produced stay in history.
- **`drain` / `undrain`** — take a machine **out of the dispatch pool** so it can be
  restarted, and put it back (issue #919). Draining is not an interruption: the
  machine keeps running whatever it already started and is simply given no new work
  from the next dispatch on, so restarting it no longer means racing the dispatcher.
  Work that would have gone there is **deferred, never failed** — it runs on another
  eligible machine on the very next re-check, and a project whose only machine is
  drained waits with a message naming the drain rather than stalling silently.
  Because the old work has to finish before a restart is safe, `drain` prints the
  machine's *current* state: either the run it is still executing, or "draining and
  idle — safe to restart". Re-running it is how you check again — the write is
  idempotent and keeps the original "draining since" instant. The drain is
  **machine-wide and sticky across the restart it was taken for**: a reconnecting
  daemon does not rejoin the pool (the router logs that it is draining at every
  handshake), nothing expires it, and only `undrain` ends it. Owner-only, exactly
  like `remove` — sign in as the machine's owner. The same two actions are on the
  machine's own page in the dashboard since issue #926 (`/workers/<worker-id>` →
  **Pool membership** → **Drain worker** / **Return to the pool**), which states the
  same "still running …" / "idle — safe to restart now" answer this command prints —
  derived there from the machine's active job, so a run whose title has not resolved
  (a PR-driven phase has no board card to take one from) still reads as "still
  running a job" rather than as an idle machine.
- **`update`** — ask a machine to move its SWARM **install root** to `<ref>` — a
  branch, a tag, or a commit id, never a command, a path, or a URL — and restart
  into it (issue #933), so a fleet is updated from the control plane instead of by
  hand on every host. What it prints is an **acknowledgement, not an outcome**: the
  machine may be offline, and even when it is connected it waits for the phases it
  is already running to finish before applying anything. No run is cancelled,
  deferred, or failed by an update.
  **Refused unless the machine is already draining**, naming
  `swarm workers drain <worker-id>` as the remedy — draining is what stops new work
  arriving into that wait — so the sequence is `drain` → `update` → read `list` →
  `undrain`. A machine can only be moved along the branch its install root already
  tracks, fetched from that checkout's own remote — never to another repository or a
  branch somebody pushed — and a dirty install root is refused outright. Since issue
  #975 there is no per-host setting that can decline a request.
  **Refused, too, for a machine that would not come back from it** (issue #997): the
  daemon applies an update by *exiting*, so one whose handshake declared
  `unsupervised` is told so and nothing is written — install it under launchd with
  `swarm-worker-agent install` and ask again, or update that machine by hand. A
  machine whose supervision is **unknown** is never refused. Like the drain and the
  ancestor check this is a precondition of the mechanism, not a host setting, so
  there is no override flag.
  A host where several daemons share one SWARM install root is supported
  (issue #935), and since issue #973 asking it brings *every* daemon on it over: the
  first to act takes a machine-local lock and does the fetch and build, the rest wait
  for it, then restart onto what it landed and report `adopted` — one fetch and one
  build per machine, with nobody logging in afterwards. An update is still refused,
  just before anything is checked out, while a peer daemon there is mid-phase, naming
  the worker to drain, so drain every daemon on such a machine before updating it. A
  daemon comes over on its own request: this command moves one machine, while
  `update --all`, `request-update` and the staged rollout ask every machine (see
  [`docs/onboarding-worker.md`](./onboarding-worker.md)).
  **A runtime-based worker takes a release version instead** (issue #1302). A worker
  `swarm-launcher run` starts has no install root to check out: it runs a signed
  runtime from `~/.swarm/runtimes/<version>/`, so `<ref>` names a **signed release** —
  `v1.6.0` or `1.6.0`, or the installation's own commit, which names the
  installation's own release. Its daemon downloads that runtime, verifies its size,
  checksum and signature against the launcher's trusted key, installs it beside the
  others, records it as the worker's **selected** version, reports `applied` and
  exits, and the launcher starts it again on that version. Two workers on one host
  asked for the same version share one download. A branch, any other commit, or a
  version with no signed release is `refused`; a failed download or verification is
  `failed` and leaves the worker on the version it has. The same drain and
  supervision preconditions apply, but no other worker on the host is waited for or
  refused — runtimes are immutable and each worker selects its own. The outcome lands back on the row and is
  shown by `list` as `update <ref> pending` while it is outstanding and
  `update <ref> <outcome>` once answered — `applied`, `adopted`, `already-current`,
  `declined`, `refused`, or `failed`. `applied` and `adopted` both restart the daemon;
  anything else leaves the machine working on the
  build it has — except for the one `failed` case where the rollback failed too,
  which leaves the install root on neither build and needs host-side repair; the
  message beside the outcome says so, so read it rather than assuming a failure was
  harmless. Re-issuing replaces a request that has not been answered yet; there
  is no cancel. Owner-only, exactly like `drain` and `remove` — this is the one
  command that changes *which code* runs on somebody's hardware, so an
  `instanceAdmin` who does not own the machine gets the same `NOT_FOUND` a stranger
  does. No dashboard equivalent yet; the CLI is the operator surface for now.
- **`update --all <ref> [--wave <n>]`** — move **every machine you own** to `<ref>`
  as a **staged rollout** (issue #940). Where the single-machine form asks one
  machine an operator has already drained, this owns the whole sequence: it drains
  at most `--wave` machines (one by default), waits for each to go idle, asks it,
  waits for it to come back **on the new build**, returns it to the dispatch pool,
  and only then starts the next wave. So a fleet update never takes the fleet's
  capacity down at once, and draining/undraining stops being a per-machine step you
  do yourself. A worker id alongside `--all` is a usage error naming both forms.
  **One run moves the whole fleet.** The rollout advances itself from there (issue
  #941) — off each machine's update report, off its reconnect, and off a periodic
  check in the control plane for the machine that applied and never came back — so
  there is nothing to re-run and nothing to sit and watch. Re-running the same
  command is still how you *read* it, and nudges it along while it does, exactly as
  re-running `drain` is how you check whether a machine has gone idle; each run
  prints the whole member table: `queued` (not reached yet, still in the pool),
  `draining` (out of the pool, waiting to go idle — draining never interrupts a
  run), `signalled` (asked, awaiting its report), `verifying` (it applied; waiting
  for a daemon on the new build to take a lease after its report — the dashboard
  calls it **Restarting**, the word the machine's update run reads in the Runs list),
  `done` (the dashboard's **Updated**), `current`
  (already on `<ref>` when the rollout reached it, so never drained or asked — issue
  #1146), `skipped`
  (settled without being moved — the rollout halted first, another session
  re-targeted the machine, it is enrolled in no project, it declared it runs under no
  process supervisor and so would not come back, or it was offline when its turn
  came and so was passed over without being drained or asked) and `failed`. A tally line counts them. A
  skipped machine goes back in the dispatch pool and the wave carries on past it.
  **Only outdated machines are moved.** When `<ref>` is a commit id, a machine whose
  declared build already is that commit (and not dirty) settles `current` and stays in
  the dispatch pool untouched, so re-running after a partial rollout drains and asks
  only the machines still behind. When every machine is already on it, nothing is
  started: the command prints `every machine you own is already on '<ref>' — nothing
  to move, so no fleet update was started` and exits 0. A branch or tag cannot be
  compared without a fetch, nor can a machine that declared no build, so those go
  through the normal drain-and-ask path.
  **A bad build halts the rollout.** A machine that reports `failed` — the build broke
  on it — or that comes back still on the build it was asked to leave (which is
  what a machine returning itself to its last known good build looks like — issue
  #934), stops the whole thing: no further machine is drained or signalled, the
  reason is recorded verbatim and printed under the table, and every machine the
  rollout had not committed to yet stays in the pool. A machine the rollout had
  already committed to when it stopped keeps being settled afterwards — the rollout
  goes on advancing until every one of them has an answer — and each that settles
  without failing returns to the dispatch pool by itself. The one machine that
  answered badly — reported a failure, or came back on the old build — is
  deliberately left **drained**, so you can look at it before it is given work again;
  the footer under the table names the `swarm workers undrain` that is still yours to
  run. A halt is
  final — fix the build and start a new rollout; there is no resume and no cancel,
  exactly as there is none for a single request.
  **A machine that refuses does not halt it.** `refused` (or the legacy `declined`)
  is that machine's own trouble — a failed `git fetch`, a dirty install root, a peer
  mid-phase — so it settles `failed` with the machine's reason under the table and the
  rollout moves on to the next machine; the refusing machine is left drained, like
  any machine of yours that answered badly.
  **A machine that stops answering does not halt it** (issue #1064). After two
  minutes of silence — the same silence the control plane already calls a machine
  *probably gone* at — the rollout gives up on that one machine: it settles `failed`
  with the reason in its own line, any outstanding request is withdrawn, the machine
  goes back in the dispatch pool whatever the rollout's scope, and the next wave is
  drained and signalled in the same pass. So a rollout can finish `completed` with a
  `failed` machine in its table — the line under the table then names every machine
  that is not on the target instead of saying they all are — and one unreachable
  laptop costs a line rather than the rest of the fleet. Machines on **three
  different hosts in a row** refusing or given up on do halt it — that is what a build
  or a target no machine can take looks like — and several workers on one host count
  as one.
  **One rollout at a time per operator.** Asking for a *different* ref while one is
  under way is refused naming `--status` rather than re-targeting a fleet mid-move;
  asking for the *same* ref simply advances it. A halted or completed rollout no
  longer blocks a new one, which is what makes "start a new one" the way past a halt.
  **Exit code 0 whenever the call succeeded**, halted rollouts included: this is a
  report, not a pass/fail. Strictly owner-scoped, deliberately — it moves your own
  machines and nothing wider, and whether an installation administrator may stage a
  rollout over machines they do not own is a separate question this does not answer.
- **`update --status`** — the same member table with nothing moved (issue #940), for
  looking at a rollout without advancing it. Since the rollout advances on its own
  this is the ordinary way to follow one: it moves whether or not you are reading.
  It reads your **latest** rollout whatever its status, so a halted one stays
  readable after it stopped, with the reason it stopped. Takes no ref, no `--wave`
  and no `--all`.
- **`request-update <ref>`** — ask **every machine on the installation**, other
  people's included, to move to `<ref>`, with one line per machine saying what became
  of it (issue #922). An **installation administrator's** command — the one write in
  this group that is, where `set-scm-credential`, `consent` and `update-enrollment`
  are strictly the machine owner's (issue #800), `remove` is the owner's or an
  administrator's (issue #1413), and the unfiltered
  roster read is an administrator's (issue #647). A caller who is not one is refused
  outright and shown nothing; it never narrows to their own machines, which would read
  as the whole installation.
  **It asks, and that is all it does**, which is why it is allowed to span owners.
  The switch that decides whether a machine is asked at all stays with the person who
  owns it and does not need the administrator: the **drain**, still strictly the
  owner's (issue #919) and not widened here. So a machine its owner has not drained
  comes back `in-pool`, untouched: this command drains nothing, undrains nothing, and
  cannot take the installation's capacity down. What it can ask *for* is bounded by
  the mechanism — the daemon's fetch takes no URL and no refspec, and the target must
  be an ancestor of the branch its install root already tracks — so an administrator
  can move a machine along the branch it already follows and nowhere else. That same
  mechanism is why a machine that declared `unsupervised` is reported and left alone
  (issue #997): the daemon applies an update by exiting, so asking it would lose it.
  Issue #975
  removed the per-host opt-in that used to sit beside the drain; see
  [`ADR-006`](./decisions/ADR-006-unconditional-worker-updates.md).
  Each line is `<worker-id>  <name>  <owner>  <disposition>`, with the same seven
  dispositions the owner-scoped fan-out reports (`requested`, `queued-offline`,
  `in-pool`, `no-project`, `unsupervised`, `already-asked`, `answered`). No machine's
  state ever refuses the whole call. Under the table, the machines
  that did not move are counted with the owners to go and ask — a drain for the
  `in-pool` ones, an enrollment for the `no-project` ones, and a
  `swarm-worker-agent install` for the `unsupervised` ones. Lines are grouped by owner for that reason.
  **Exit code 0 whenever the call succeeded**, however many machines were skipped: a
  report, not a pass/fail. **Every request records who made it** on the machine's own
  row (`workers.update_requested_by_user_id`, beside the build and the instant), and
  the API server logs one `installation-wide worker update requested` line per call;
  see [`docs/onboarding-worker.md`](./onboarding-worker.md) for both reads. This is
  the one-shot request, not the staged rollout: waves, drains and halting stay
  `update --all`, which is each owner's own.
- **`sweep-worktrees <worker-id>`** — ask a machine to remove its own `task-<id>`
  checkouts that nothing has touched for the project's
  `worktreeRetention.abandonedAfterDays` (10 by default), across every project it
  holds an **active** enrollment for (issue #955). A `pending` or `suspended`
  enrollment is skipped — that project never accepted the machine — while a project
  whose *sharing consent* was withdrawn is still swept: consent decides whether it
  may be given work there, and a sweep gives it none. This is the age-based sweep
  phase 1 of issue #951 built,
  reaching the checkouts the ordinary retention sweep keeps forever: it removes them
  **including** the ones holding uncommitted changes or unpushed commits, and
  *records* that rather than being stopped by it. A checkout something is still
  using — leased by a live run, or pinned by a resumable one — is exempt at any age,
  and on the machine doing the sweeping its own in-flight set is what answers that,
  so a phase running right now is never disturbed; the sweep also *holds* each
  checkout's lease across its removal, so one dispatched mid-sweep cannot be given
  the directory about to go.
  **It prints the machine's last sweep, then asks for a new one.** Each removed path
  comes with how many days it had gone untouched and whether it held uncommitted or
  unpushed work, under a line counting what was removed, kept live, and failed. Both
  halves are in one command because a machine keeps only its most recent sweep, so an
  operator asking for another wants to see the one it stands to replace. Asking does
  not itself erase it (issue #956) — the stored record is replaced by the machine's
  next *report* — so a machine asked and not yet heard from still reads as what it
  last swept, here and in `sweeps`. The new answer lands on the row later and is
  printed by the next run, exactly as `update`'s outcome is read back through `list`.
  **No drain**, unlike `update`: a sweep disturbs no in-flight run,
  and it removes only `task-<id>` checkouts under a project's own `worktreeRoot`, so
  `worktreeRetention.abandonedAfterDays` is the whole of the opt-out. A machine that
  is offline when you ask keeps the request on its row and is handed it on its next
  connection; one project failing is counted and reported and the rest are still
  swept. Owner-only, like `drain` and `update`. **You do not have to ask**: the API
  server asks every machine on the installation once a week on its own clock
  (`SWARM_WORKTREE_ABANDONED_SWEEP_INTERVAL_MS`, issue #956), and `sweeps` below is
  how those answers are read.
- **`sweeps`** — what the **fleet** last deleted (issue #956): one block per machine
  on the installation with its last recorded sweep and every path that sweep removed,
  each with its age and whether it held uncommitted or unpushed work. A machine that
  has never reported prints "never swept"; one that has been asked and not yet
  answered — typically offline since the weekly signal went out — says so, and is
  handed the request on its next connection.
  **It asks for nothing**, which is exactly what `sweep-worktrees` cannot do: before
  this existed, reading a machine's sweep cost that machine another sweep. Once
  sweeps are requested by a schedule rather than by the operator reading them, this is
  the ordinary way to read them. "Never swept" means the machine has never reported
  one — an unanswered weekly ask never blanks the record, so the last sweep and the
  outstanding request are printed together.
  An **installation administrator's** read, like the unfiltered `list` (issue #647):
  it reads across every owner's machines. A caller who is not one is refused outright
  rather than shown their own, for the same reason `request-update` is. Exit code 0
  whatever it prints, a fleet that has never swept included — a report, not a
  pass/fail. It takes no arguments.
- **`enroll`** — enroll a worker into a project with allowed CLIs (`--cli`, a
  subset of the worker's capabilities) and `--concurrency`, this worker's share of
  the project. Omit `--concurrency` for `1` (the default): one of the project's
  jobs at a time on this machine. A larger value lets the project run several jobs
  here at once — since issue #1190 retired the project-wide job cap, this is the
  only bound on how many of the project's jobs run at once on the machine. There is
  no value meaning "no per-worker limit" — every enrollment states its share.
  **Enrolling your own machine in a project you administer creates it active and
  consenting** (issue #784), since both approvals are already yours; otherwise it
  starts pending with sharing consent off, and `--active` / `--consent` then approve
  it and grant consent (operator seeding) — each applied only when the created
  enrollment is not already in that state, and each refusal reported. Approval is a
  project administrator's call, so `--active` can be refused on a project you do not
  administer — and `--consent` is strictly the machine owner's, so it can be refused
  when you are seeding somebody else's machine. Either refusal leaves the enrollment
  **created**, so the command says so (its status and consent) and prints the steps
  that really remain — `swarm workers approve <worker-id> <project-id>`, a project
  administrator's call, and `swarm workers consent <worker-id> <project-id> on`, the
  owner's — never "enroll it again", which from there can only answer `CONFLICT`.
  The enrollment's **allowed
  pipeline phases** start as every phase — narrow them per project on the worker
  detail screen (`/workers/<id>`); there is no flag for them yet. **A project whose
  repository is not the worker's own checkout is refused** (exit 1, naming both
  repositories): a worker holds one checkout, so work for another repository could
  only be refused when it got there. A worker that has not declared a repository —
  one that never connected, or whose checkout has no identifiable `origin` — is
  enrolled as before.
- **`update-enrollment`** — change an *existing* enrollment's execution constraints.
  `--cli` replaces the allowed CLIs (still a subset of the worker's declared
  capabilities — widen those with `set-cli` first) and `--concurrency` replaces
  this worker's share of the project. At least one flag is required; an omitted
  flag leaves the stored value alone, and there is no value that clears either.
  Approval status and sharing consent are untouched (`approve` / `consent`). A
  change takes effect on the **next** dispatch and never interrupts a running agent.
  The machine's owner alone may do it (narrowing 4).
- **`approve`** — approve a pending enrollment (worker + project) → active. A
  project administrator's call.
- **`consent`** — turn an enrollment's owner-controlled sharing consent on or off.
  Revoking it blocks future dispatch without stopping a running agent. The
  machine's owner alone may do it (narrowing 4), so sign in as them.

The last three take a `(worker-id, project-id)` pair while the underlying mutations
are keyed on an enrollment id, so they resolve the pair through `workers.getById`
first; a pair naming no enrollment reports
`no enrollment for worker '<id>' in '<project>'` as it always has. That read is
scoped to the projects you can see, so an owner who is not a member of the project
their machine is enrolled in cannot address the enrollment from here — join the
project, or use the worker detail screen.

A worker is a local execution environment owned by a
SWARM user; an enrollment offers it to a project, and it is routable **only while
active AND sharing consent is on**. A project with no enrolled workers is
unfederated and runs locally.

> **Known gap:** an enrollment's **allowed pipeline phases** still have no CLI
> flag (`enroll` starts them at every phase, and `update-enrollment` does not
> change them). Edit them on the worker detail screen (`/workers/<id>`).

### `swarm worktrees`

```bash
swarm worktrees prune [--project <id>] [--dry-run]
```

- **`prune`** — sweep and remove stale per-task worktrees under
  `.swarm-workspaces/`. A worktree is only removed when it is safe to discard: not
  leased (in-flight), not pinned by a resumable deferred/failed run, with no
  uncommitted changes **and** no unpushed local commits — anything else is
  reported as skipped and left in place. It also reaps **expired host-local
  coordination markers** under `.swarm-workspaces/.swarm-state` — a lapsed lock
  directory, preservation pin or takeover guard, and a preservation staging file
  (`*.tmp`) stranded by a crash — each on its own TTL, printing every path it
  swept (issue #721). A marker still inside its TTL and any unrecognised entry
  there are left alone. `--project <id>` limits the sweep to one project
  (default: all configured projects); `--dry-run` reports what would be pruned
  and swept without removing anything.

Requires `DATABASE_URL` (project config) and `REDIS_URL` (in-flight check).
Wrapper: `npm run worktrees:prune`.

### `swarm pm`

```bash
swarm pm webhook list --project <id>
swarm pm webhook create --project <id>
swarm pm webhook delete --project <id> --id <webhook-id>
```

- **`webhook create`** — register the **Trello board webhook** for a project: the
  subscription is created against the project's `pm.boardId` with
  `<WEBHOOK_CALLBACK_BASE_URL>/trello/webhook` as its callback URL and a
  SWARM-identifying description. **Idempotent** — an existing webhook with the same
  board and callback URL is reported and left alone rather than duplicated (Trello
  would happily create a second one, doubling every delivery).
- **`webhook list`** — the webhooks this project's Trello token owns, one per line
  (`<id>  board <board-id>  <callback-url>`), marking the project's own and any
  Trello has deactivated.
- **`webhook delete`** — delete one webhook by the id `list` prints.

**Trello only** (issue #589). Every other provider's webhook is configured by a
human in the provider's own UI — a GitHub repo/org hook, Linear's Settings → API
screen, Jira's WebHooks screen — so there is nothing for SWARM to create; a Trello
webhook is a REST resource bound to one board and one callback URL, owned by the
token that created it. A project on another PM provider exits `1` naming its
provider.

Requires `DATABASE_URL` (the project's config and PM credentials) and
`WEBHOOK_CALLBACK_BASE_URL`. The second is **not optional here** and every action
refuses without it: Trello confirms a subscription with a `HEAD` request to the
callback URL before creating it, and signs every later delivery over that exact
URL, so one registered against a request-derived URL would `401` on every delivery.
A creation Trello refuses is reported verbatim together with that reachability hint
(tunnel up, router running, the URL answering `200`). Changing the base URL later
means `webhook delete` then `webhook create` — SWARM never rewrites a subscription
in place.

This is deliberately not folded into [`swarm config apply`](#swarm-config): that
command is a local-file → Postgres loader with no outbound provider calls, and
giving every seed run a network dependency and a partial-failure mode is a bigger
decision than webhook creation needs. See
[`configuration.md`](./configuration.md) for the Trello board mapping and its
credential roles.

---

## Worker launcher — `swarm-worker`

The command a **clone-free** worker host runs (issues #1283, #1311): the launcher
package's `bin/swarm-worker.js` (`npm run build:worker-launcher`), or the same file in
a clone after `npm run build`. It needs only Node >= 22, and it reads and writes no
`.env` — each command is handed its installation's URL by a flag, an answer, or a
worker profile. A worker host gets it from its installation, with no clone:
`curl -fsSL https://<installation>/install.sh | sh`, run in the project checkout,
installs it and runs `setup` (`… | sh -s -- <subcommand> [flags]` runs another
command, or passes flags to `setup`). On Windows the same is
`irm https://<installation>/install.ps1 | iex` in PowerShell, with
`& ([scriptblock]::Create((irm https://<installation>/install.ps1))) <subcommand> [flags]`
as the `sh -s --` form, and `swarm-worker` is then a `swarm-worker.cmd` on the user
`PATH` (issue #1324); see
[`docs/onboarding-worker.md`](./onboarding-worker.md#the-whole-thing-end-to-end).

```bash
swarm-worker setup [--control-plane-url <url>] [--email <email>] [--password-file <path|->]
                   [--project <id>] [--cli <c1,c2>] [--name <name>]
                   [--scm-token-file <path|->] [--no-autostart] [--yes]
swarm-worker login [--control-plane-url <url>] [--email <email>] [--password-file <path|->]
swarm-worker status [<workerId>]
swarm-worker agent <install|uninstall|status|logs> --profile <workerId>
swarm-worker migrate [<checkout>] [--control-plane-url <url>] [--yes]
swarm-worker run <workerId>
swarm-worker runtimes
swarm-worker --version
```

### `swarm-worker setup`

Run in the project checkout the worker is to serve. It ends with a
**profile-based** worker (`~/.swarm/workers/<id>/profile.json`) that is registered,
enrolled, credentialed, on a verified runtime, under its login service (a
LaunchAgent on macOS, a Task Scheduler task on Windows — see
[`swarm-worker agent`](#swarm-worker-agent)), and connected:

1. **Session.** A live cached session for the URL (`~/.swarm/operator-sessions/`,
   as `swarm login` caches it) is reused with no password asked — unless `--email`
   names someone else. Otherwise it signs in with your email and password and caches
   only the session token (`700`/`600`).
2. **Project.** Picked from the projects you can access (`workers.enrollableProjects`
   — id, name and your role, exactly what `projects.listMine` lists to you): the only
   one is picked for you; several are a numbered list, offering the one named like
   the checkout's repository (which `--yes` accepts). `--project` must be one of them.
3. **CLIs and name.** The agent CLIs on `PATH` (confirmable; `--cli` overrides) and
   `<you>_<host>_<repo>` (`--name` overrides).
4. **SCM token.** Your source-control credential for the project's provider
   (`workers.projectScmProvider`), typed without echo or read from
   `--scm-token-file`.
5. **Register, enroll, store** — [`swarm workers setup --profile`](#swarm-workers)'s
   own code, with its refusals and recovery hints. It refuses a checkout that
   already has a cached worker, or that a profile already serves for the same
   installation.
6. **Runtime.** The installation's runtime is downloaded and verified now
   (`ensureRuntime`). A verification refusal exits 1 before any login service is
   installed, naming the `swarm-worker-agent install --profile <id>` (on Windows,
   `swarm-worker agent install --profile <id>`) to retry with; an
   installation that serves no runtime yet, or cannot be reached for it, is a
   warning — the launcher fetches it at start.
7. **Start.** The worker's login service — `swarm-worker-agent install --profile
   <id>` on macOS, a Task Scheduler task on Windows — then up to 60 s of
   `workers.listMine` until the worker is `connected` (exit 1 if it never is, naming
   `swarm-worker status <id>`). On any other platform, or with `--no-autostart`, it
   prints `swarm-worker run <id>` instead.

Every question has a flag. With no terminal a missing answer fails **naming its
flag** (CLIs and name default instead); `--yes` accepts every default. Secrets are
never arguments: `--password-file` and `--scm-token-file` take a path or `-` for
stdin, and only one of them may be `-`. The password is never echoed, printed,
logged or stored; the SCM token is sent once, to `workers.scmCredentials.set`; the
worker credential stays in the profile. An enrollment into a project you do not
administer is created **pending**: setup still installs and starts the worker, and
says what is still outstanding — the approval a project administrator gives, and
sharing consent if it is not yet on.

The package ships no `swarm` CLI, so every step setup leaves for you to finish by
hand names the worker's page on the installation's dashboard,
`<control-plane-url>/workers/<id>`, rather than a `swarm workers …` command:
approving and consenting a pending enrollment, setting an operator credential the
control plane refused (setup then exits 1 before starting the worker — set it there,
and the profile setup already wrote starts with `swarm-worker run <id>`), and
deleting the worker that already serves a checkout setup refuses to register again.

### `swarm-worker login`

Signs in afresh and caches the session token, exactly as `swarm login` does but with
no `.env`. The URL defaults to the installation this host's profiles serve when they
serve exactly one; the email to the identifier last signed in there.

### `swarm-worker status`

For each profile (or just `<workerId>`): its login service, as the host's service
manager reports it — `swarm-worker-agent status --profile <id>` on macOS, the Task
Scheduler task's state, last run and keep-alive pid on Windows, the foreground
command elsewhere; its runtime, from `state.json` (selected version and whether it is
installed, the version last started, a version on trial); and — when a session for
its installation is live — the control plane's view from `workers.listMine`:
connected or not, last seen, drained, and each enrollment's state. Without a live
session it shows the local view and says to run `swarm-worker login`. Exits 0 only
when every worker reported is connected.

### `swarm-worker agent`

```bash
swarm-worker agent install   --profile <workerId>
swarm-worker agent uninstall --profile <workerId>
swarm-worker agent status    --profile <workerId>
swarm-worker agent logs      --profile <workerId>
```

Manages a profile worker's **login service** — what starts it at login, keeps it
running, and starts it again after it exits for an update (issue #1323). `setup`
installs it; this is how to reinstall, inspect, follow or remove it by hand.

- **macOS** — every action is handed verbatim to the package's
  `swarm-worker-agent … --profile <id>` (a launchd LaunchAgent,
  [`launchd-worker-autostart.md`](./launchd-worker-autostart.md)), `update` included.
- **Windows** — a per-user Task Scheduler task named
  `swarm.worker.<host>.<id>.<hash8>` (the LaunchAgent label's scheme), triggered
  **at log on**, running in your own session with least privilege — no admin, no
  stored password. Its action is `conhost.exe --headless "<node>"
  "<launcher>\bin\swarm-worker.js" service-run <id>` in the profile directory.
  `swarm-worker service-run <id>` (internal; the task runs it) is the keep-alive
  loop: it starts `swarm-worker run <id>`, waits for it, and starts it again 30 s
  later whatever the exit code — Task Scheduler restarts nothing that exits 0, which
  is how the daemon exits after an update. It records its pid, worker id and start
  time in `<profileDir>/service.pid` and logs to `<profileDir>/logs/service.log`
  beside the daemon's `worker.log`. `install` refuses while another live daemon holds
  one of the profile's checkouts, stops a running loop (`taskkill /T`), creates the
  task and starts it now. A recorded pid is killed only once PowerShell's
  `Win32_Process` confirms it is still that loop — its command line ends
  `service-run <id>` and it started no later than the record says — so a pid Windows
  has since reused for another program is left alone (only `schtasks /End` runs); `uninstall` stops it and deletes the task (logs are kept), and
  finds it by name even when the profile is gone; `status` shows the task's state,
  last run and result and the loop's pid; `logs` prints the last 50 lines of both
  logs and follows them until Ctrl-C. `update` is refused: a profile worker updates
  when its installation asks (`swarm workers update`, or the dashboard).
- **Anywhere else** there is no service manager, and it names
  `swarm-worker run <id>` to run in the foreground.

### `swarm-worker migrate`

Moves a **clone-based** worker — one a SWARM clone's LaunchAgent runs as `swarm
run:worker` in its checkout — onto this launcher, keeping the worker (issue #1313).
`curl -fsSL https://<installation>/install.sh | sh -s -- migrate` installs the
launcher and runs it with `--control-plane-url <installation>`. `<checkout>`
defaults to the current directory: the checkout the worker was registered in.

It reads the worker id, credential and extra checkouts from that checkout's
credential cache (`~/.swarm/worker-credentials/<sha256>/credential.json`), finds the
clone from the LaunchAgent whose `WorkingDirectory` is the checkout and whose
`ProgramArguments` run `<clone>/bin/swarm.js run:worker`, and reads the
installation from that agent's `SWARM_CONTROL_PLANE_URL`, else the clone's `.env`.
Before changing anything it refuses: no cache entry; a profile that already serves
the checkout (or one of its extras) for that installation, or already exists for the
worker; a `--control-plane-url` that differs from the clone's after normalising —
naming both, since the credential belongs to one; an installation that serves no
runtime; and a credential the control plane does not accept (a `HEAD` of its runtime
artifact with the credential as bearer, answered 401). Then it confirms, warning
that a run in progress is interrupted and retried as on any daemon restart and
pointing at the worker's dashboard page to drain it first (`--yes` skips the
question; with no terminal, `--yes` is required), and in order:

1. writes `~/.swarm/workers/<id>/profile.json` — the same id, credential and URL,
   `repoRoots` = the checkout then its extras;
2. installs and verifies the runtime (`ensureRuntime`) — a refusal removes the
   profile and leaves the clone worker as it was;
3. stops and removes the clone's agent with the clone's own
   `<clone>/bin/swarm-worker-agent uninstall <checkout>`, and waits up to 60 s for
   its daemon to release the checkout locks;
4. installs the profile agent with the package's `swarm-worker-agent install
   --profile <id>` — a failure reinstalls the clone's agent, removes the profile,
   and says so;
5. deletes the credential cache entry, so `swarm run:worker` in the checkout cannot
   start a second copy.

No register or enroll call is made, so the worker id, its enrollments and the stored
operator SCM credentials are unchanged, and the credential is never printed. It
ends saying the worker now runs from the launcher and no longer needs the clone,
listing any other clone agents still running that clone (or saying it can be
deleted), and pointing at `swarm-worker status <id>`. With no clone LaunchAgent for
the checkout (a worker started by hand, or off macOS) `--control-plane-url` is
required; it writes the profile, installs the runtime and deletes the cache entry,
then prints `swarm-worker run <id>` to start the worker once the old daemon is
stopped. A profile worker `swarm workers setup --profile` created from a clone needs
no migration: re-run `swarm-worker-agent install --profile <id>` from the package to
point its agent at the launcher.

### `swarm-worker run` / `runtimes`

The launcher's own commands (`swarm-launcher run|runtimes`) — see
[Profile-based workers](./MANUAL.md#the-worker) in the manual.

---

## Process & dev scripts (`npm run`)

The host processes and tooling that live outside the `swarm` CLI. Run from the
repo root.

### Services

| Script | Description |
| --- | --- |
| `npm run dev:api` | Migrate the DB, free `API_PORT`, then start the API server (`:3101`) with `--watch` scoped to `./src` (`.env` is loaded by the `bin/load-env.js` preload rather than `--env-file`, which under `--watch` would watch the whole checkout, issue #1051). In dev it serves the API only; it also serves the built dashboard SPA from `dashboard/dist` when that exists. It also runs the control-plane host maintenance loop — the orphaned-run reap and the worktree retention sweep (`src/api/maintenance.ts`, issue #550). |
| `npm run start:api` | Build the dashboard, then run `dev:api` — the recommended **same-origin** mode where one process serves the SPA + API on `:3101` (used for public/tunnel access). |
| `npm run reload` | After `git pull`: sync both dependency trees, rebuild the dashboard (`dist`, picked up live by a running `dev:api`/`start:api` since it serves `dist` from disk), and apply migrations. Does **not** restart the worker or rebuild the router — do those manually if their code changed (it prints the reminder). |
| `npm run reload:all` | `reload` plus the step it only reminds you about: `docker compose up -d --build --wait router`. The router image *bakes* `dist` (`Dockerfile.router` — no source mount), so a pulled change is invisible to the control-plane dispatcher until it is rebuilt; `--wait` blocks on the service healthcheck, so a router that comes back broken fails the command instead of passing silently. Migrations still run before the rebuild, so the API is never left reading an older schema than the router — which applies them again itself at startup (`src/router/index.ts`). Still does **not** restart workers: they run phase code from their own checkout on their own machines, remote ones included. |
| `npm run reload:base` | The steps `reload` and `reload:all` share (deps, dashboard, migrations), with no closing reminder. Not meant to be run directly — it exists so the two reminders can differ without duplicating the chain. |
| `npm run dev:worker` | Start the worker (`src/transport/connect-entry.ts`). **This is the worker** — the only one, on every machine, remote or the control-plane host itself, where it points `SWARM_CONTROL_PLANE_URL` at the router over loopback (issue #551). It is not in Docker Compose, holds no `DATABASE_URL`/`REDIS_URL`, and needs `SWARM_WORKER_CREDENTIAL` and `SWARM_CONTROL_PLANE_URL` in `.env` — no operator SCM credential since issue #765, which arrives per assignment (`swarm workers set-scm-credential`). Besides running phases it reports **this machine's** agent-CLI quota to the control plane (issue #825) — shortly after startup, then every six hours — which is what fills the dashboard's CLI Quotas page for this worker's owner; a failed probe or report is logged and never stops the daemon. On the machine that *registered* the worker, [`swarm run:worker`](#swarm-runworker) starts this same script with both host-local values filled in from the per-checkout credential cache, so nothing has to be pasted (issue #788); this explicit form stays the path for a remote machine or a process supervisor. |
| `npm run dev:worker:watch` | Same as `dev:worker`, with `--watch` auto-restart. |
| `npm run dev:worker:seed` | Apply `swarm.config.json` (`db:seed`) then start the worker. Control-plane host only — `db:seed` needs `DATABASE_URL`. |
| `npm run dev:dashboard` | Start the dashboard Vite dev server (`:5173`) — local development only; not what you expose publicly. |
| `npm run dev:router` | Free `ROUTER_PORT`, then run the router (webhook receiver) on the host with `--watch` — for router development (in normal operation the router runs in Compose). |
| `npm run serve` | Run the **all-in-one control plane** (`src/serve/index.ts`, issue #1148) from source: the router's routes and the API server's routes, the dashboard and one `/health` on one port (`PORT`, default `3000`; bind address `SWARM_SERVE_HOST`). Applies migrations before binding, refuses to start in single-user mode or without a valid `CREDENTIAL_MASTER_KEY` unless `SWARM_SERVE_ALLOW_INSECURE=true`, and leaves the checkout-dependent worktree retention sweep off unless `SWARM_SERVE_WORKTREE_SWEEP=true`. Run from the repo root, after `npm run build:dashboard`. An alternative to the two-process layout, not a replacement — see [`MANUAL.md`](./MANUAL.md#one-process-one-port-all-in-one-control-plane). |
| `npm run start:serve` | The same from compiled output (`dist/serve/index.js`), after `npm run build`. |
| `npm run dev` | Run `src/index.ts` (combined entry) with `--watch`. |

### Autostart on macOS

The two host processes — the API server and the worker — are foreground processes
that otherwise occupy a terminal tab each. On **macOS only**, each has a launchd
wrapper shipped in this package's `bin`, so they start at login instead. Both take
an optional `<checkout>` argument that defaults to the current directory. (On
Linux the equivalent is a `systemd --user` unit running the same command with
`WorkingDirectory=` set to the checkout; the scripts say so rather than
half-working.)

| Command | Description |
| --- | --- |
| `swarm-api-agent install` | Write and start the API server's LaunchAgent for this installation checkout, then wait for `/health`. Refuses while a `dev:api` you started by hand is running for that checkout. |
| `swarm-api-agent uninstall` | Stop the agent and remove it (logs are kept). |
| `swarm-api-agent status` | Loaded? pid? last exit code? plus a live `/health` answer, which `launchctl` alone cannot distinguish from a `KeepAlive` restart loop. |
| `swarm-api-agent restart` | `launchctl kickstart -k`, then wait for `/health`. For an `.env` change, a migration, or a wedged server — pulled *source* changes are already picked up by `dev:api`'s `--watch`. |
| `swarm-api-agent reload [--all]` | Run [`npm run reload`](#services) (`--all`: `reload:all`) in the foreground, then restart and wait for `/health`. A failed migration or build stops the chain before the restart. Workers are still yours to restart (`swarm-worker-agent update`). |
| `swarm-api-agent logs` | Tail this installation's stdout + stderr logs. |
| `swarm-worker-agent install` | Write and start the worker's LaunchAgent for a registered worker checkout — a wrapper around [`swarm run:worker`](#swarm-runworker). Refuses while a worker is already running for that checkout. One agent per **primary** checkout serves every checkout the worker holds (issue #1059); never install one in an extra checkout. |
| `swarm-worker-agent install --profile <worker-id>` | The same for a **profile-based** worker (issue #1297): the agent runs this installation's `swarm-worker run <worker-id>` (`<installation>/bin/swarm-worker.js`; the installation may be the clone-free launcher package, issue #1283) from `~/.swarm/workers/<worker-id>`, and its label names the host of the installation the profile serves. Refuses a missing or unreadable profile, and a daemon already running for any of its checkouts. `uninstall` / `status` / `logs` take `--profile <worker-id>` too; `update` never restarts a profile agent. |
| `swarm-worker-agent uninstall` | Stop that agent and remove it (logs are kept). |
| `swarm-worker-agent status` | Show whether that checkout's agent is loaded and running. |
| `swarm-worker-agent logs` | Tail that checkout's worker logs. |
| `swarm-worker-agent update [<checkout>]` | The emergency update, run on the machine itself: `git pull --ff-only` + `npm ci` + `npm run build` in **this SWARM installation** (the checkout the agents' `swarm` launcher resolves into, not the worker checkout), then restart every worker agent running it. All three steps run in the foreground and a failure stops the chain before anything restarts, so a failed pull or build leaves every daemon on the build it already had. With a `<checkout>` it restarts only that agent; the installation is pulled and rebuilt either way, since there is one build behind all of them. `kickstart -k` kills a daemon outright, so a phase in flight is lost. |
| `swarm-repo-renamed <old> <new> [--dry-run]` | Re-point every worker checkout on this machine whose `origin` is `<old-owner/repo>`, then restart its agent. Run it **after** the control plane knows the new name. |

Full detail, including what the generated plists do and why:
[`docs/launchd-api-autostart.md`](./launchd-api-autostart.md) and
[`docs/launchd-worker-autostart.md`](./launchd-worker-autostart.md).

### Build & production start

| Script | Description |
| --- | --- |
| `npm run build` | Compile TypeScript (`tsc`) and rewrite path aliases (`tsc-alias`) into `dist/`. |
| `npm run build:dashboard` | Build the dashboard SPA into `dashboard/dist`. |
| `npm run start` | Run the compiled combined entry (`dist/index.js`). |
| `npm run start:worker` | Run the compiled worker (`dist/transport/connect-entry.js`). |
| `npm run worker` | `build` then `start:worker`. |

### Database

| Script | Description |
| --- | --- |
| `npm run db:migrate` | Apply pending Drizzle migrations (`drizzle-kit migrate`). |
| `npm run db:seed` | `swarm config apply` — load `swarm.config.json` into Postgres. |
| `npm run db:generate` | Generate a new migration from schema changes (`drizzle-kit generate`). |
| `npm run db:push` | Push the schema directly to the DB without a migration file (`drizzle-kit push`) — dev only. |
| `npm run db:studio` | Open Drizzle Studio against the DB. |

### Queue & worktrees

| Script | Description |
| --- | --- |
| `npm run queue:clear` | `swarm queue clear` with `.env` loaded — cancel all pending queue work. |
| `npm run worktrees:prune` | `swarm worktrees prune` with `.env` loaded — prune stale worktrees. |

### Agent containment

| Script | Description |
| --- | --- |
| `npm run check:containment` | Prove that `SWARM_AGENT_CONTAINMENT=worktree` actually contains a run, before enabling it (issue #614). Applies the same permission profile `src/harness/containment.ts` builds for a real run and asserts a write inside the worktree succeeds while writes to the parent directory and `$HOME` fail, with `api.github.com` still reachable. Takes an optional directory (`npm run check:containment -- /path/to/task-123`), defaulting to the current one. Drives `codex sandbox`, so it needs no model, no quota, and no network round-trip to an LLM — re-run it after any CLI upgrade. Exits non-zero on any failure, `codex` not being installed included. See [`docs/agent-containment.md`](./agent-containment.md). |

### Verification

| Script | Description |
| --- | --- |
| `npm run verify` | `lint` + `typecheck` + `test` — the full pre-merge gate. |
| `npm test` | Unit tests (Vitest) + dashboard tests. |
| `npm run test:unit` | Unit-project tests only. |
| `npm run test:integration` | Integration-project tests (need the test DB — see below). |
| `npm run test:all` | Every Vitest project. |
| `npm run test:watch` | Unit tests in watch mode. |
| `npm run test:coverage` | Unit tests with coverage. |
| `npm run test:dashboard` | Dashboard tests. |
| `npm run test:db:up` / `test:db:down` | Start / tear down the integration-test Postgres (`docker-compose.test.yml`). |
| `npm run lint` / `lint:fix` | Biome check (write mode fixes in place). |
| `npm run typecheck` | Type-check the backend (`tsconfig.typecheck.json`). |
| `npm run typecheck:dashboard` | Type-check the dashboard. |
