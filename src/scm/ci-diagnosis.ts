/**
 * What SWARM's CI agent found when it settled a Respond-to-CI run `no-fix`
 * (issue #1488, phase 1) — the durable, structured half of the explanation it
 * otherwise only posts on the pull request. Recorded on the run row
 * (`runs.ci_diagnosis`) and read back by the once-only shared-check-failure
 * report (`src/dispatch/shared-check-failure.ts`). Nothing acts on the cause yet.
 *
 * Pure Zod with no Node imports, so the transport protocol can share it.
 */

import { z } from 'zod';

/**
 * Where the agent attributes a failure it would not fix:
 *
 * - `pull-request` — this pull request's diff causes it (normally a `fixed` run).
 * - `base-branch` — code or tests already on the base branch fail regardless of
 *   this diff: the failure reproduces on the base branch without it.
 * - `environment` — the runner, the network, credentials or a service outside the code.
 * - `flaky` — nondeterministic, passes on a re-run, no identified cause.
 */
export const CI_FAILURE_CAUSES = ['pull-request', 'base-branch', 'environment', 'flaky'] as const;

export type CiFailureCause = (typeof CI_FAILURE_CAUSES)[number];

/** The most failing tests a diagnosis carries; a hand-off naming more is cut to these. */
export const CI_FAILING_TESTS_MAX = 50;

/** The longest failing-test name a diagnosis carries; a longer one is truncated. */
export const CI_FAILING_TEST_NAME_MAX = 500;

/** The longest diagnosis summary recorded: the agent's PR explanation, truncated. */
export const CI_DIAGNOSIS_SUMMARY_MAX = 4000;

export const CiDiagnosisSchema = z.object({
	/** The head the Respond-to-CI run was dispatched on, so a read can key on it. */
	headSha: z.string().min(1),
	/** `null` when the agent named no cause. */
	cause: z.enum(CI_FAILURE_CAUSES).nullable(),
	summary: z.string().max(CI_DIAGNOSIS_SUMMARY_MAX),
	/** `[]` when the agent named none. */
	failingTests: z.array(z.string().min(1).max(CI_FAILING_TEST_NAME_MAX)).max(CI_FAILING_TESTS_MAX),
});

export type CiDiagnosis = z.infer<typeof CiDiagnosisSchema>;

/** Cut `text` to at most `max` characters, marking a cut with a trailing ellipsis. */
export function truncateText(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * The failing tests a hand-off named, cut to what a diagnosis carries: anything
 * that is not a non-blank string is dropped, each name is truncated to
 * {@link CI_FAILING_TEST_NAME_MAX}, and only the first {@link CI_FAILING_TESTS_MAX}
 * are kept. The hand-off schema applies it so an over-long list can never fail an
 * otherwise valid `no-fix` run (it records a diagnosis nothing acts on yet).
 */
export function boundFailingTests(names: readonly unknown[]): string[] {
	return names
		.filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
		.slice(0, CI_FAILING_TESTS_MAX)
		.map((name) => truncateText(name.trim(), CI_FAILING_TEST_NAME_MAX));
}

/** The diagnosis a `no-fix` hand-off records for the head it was dispatched on. */
export function ciDiagnosisFromHandoff(
	headSha: string,
	handoff: { body: string; cause?: CiFailureCause; failingTests?: string[] },
): CiDiagnosis {
	return {
		headSha,
		cause: handoff.cause ?? null,
		summary: truncateText(handoff.body, CI_DIAGNOSIS_SUMMARY_MAX),
		failingTests: handoff.failingTests ?? [],
	};
}
