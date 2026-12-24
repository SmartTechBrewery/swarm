-- Issue #1500: a structural `auth` failure from a real agent run becomes a durable
-- fact about a (worker, CLI) pair, so the federated dispatch gate refuses that pair
-- with `cli-logged-out` while the machine's other CLIs stay routable.
--
-- Its own table rather than `worker_cli_rate_limits`: a lost login has no known
-- return time and carries its own gate reason and operator copy. `recheck_at` is a
-- coded backstop (`CLI_LOGIN_RECHECK_MS`) until a worker-side login check releases the
-- record, so a row nobody clears cannot wedge a CLI forever: the read filters on it,
-- and a still-logged-out CLI simply writes the row again. Nothing is backfilled.
CREATE TABLE "worker_cli_login_required" (
	"worker_id" uuid NOT NULL,
	"cli" text NOT NULL,
	"observed_at" timestamp DEFAULT now() NOT NULL,
	"last_observed_at" timestamp DEFAULT now() NOT NULL,
	"recheck_at" timestamp NOT NULL,
	"detail" text,
	"dispatch_id" uuid,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "worker_cli_login_required_worker_id_cli_pk" PRIMARY KEY("worker_id","cli")
);
--> statement-breakpoint
ALTER TABLE "worker_cli_login_required" ADD CONSTRAINT "worker_cli_login_required_worker_id_workers_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."workers"("id") ON DELETE cascade ON UPDATE no action;