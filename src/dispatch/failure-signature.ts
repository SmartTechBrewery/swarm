/**
 * The #1474 failure signature — each failing check's latest attempt and the first
 * step it failed in — and the one comparison of two of them. Shared by the
 * approved-head re-run policy (`./approved-head-checks-rerun.ts`, whether a re-run
 * failed differently from the `no-fix` verdict's failure) and the shared check
 * failure (`./shared-check-failure.ts`, issue #1492: whether a head fails a check
 * the way the standing episode opened on). A leaf module, so neither has to import
 * the other for it.
 */

import type { AdjudicatedFailureSignature } from '../db/schema/reviewVerdicts.js';
import type { CheckAttemptRunner } from '../scm/types.js';

/**
 * A failure signature (issue #1474): the **latest** attempt of each failing check
 * — of the checks in `failedChecks`, or of every check when it names none — and
 * the first step it failed in. `null` when no kept attempt reports a step at all
 * (`failedStep` omitted), which is how a provider without step data gives no
 * signature.
 */
export function failureSignatureOf(
	attempts: readonly CheckAttemptRunner[],
	failedChecks: readonly string[],
): AdjudicatedFailureSignature | null {
	const named =
		failedChecks.length > 0
			? attempts.filter((attempt) => failedChecks.includes(attempt.check))
			: attempts;
	const latest = new Map<string, CheckAttemptRunner>();
	for (const attempt of named) {
		const kept = latest.get(attempt.check);
		// A later attempt wins; on a tie (two jobs of one name), a concrete step does.
		if (
			!kept ||
			attempt.attempt > kept.attempt ||
			(attempt.attempt === kept.attempt && typeof kept.failedStep !== 'string')
		) {
			latest.set(attempt.check, attempt);
		}
	}
	const kept = [...latest.values()];
	if (!kept.some((attempt) => attempt.failedStep !== undefined)) return null;
	return kept.map(({ check, attempt, failedStep }) => ({
		check,
		attempt,
		failedStep: failedStep ?? null,
	}));
}

/**
 * Whether `latest` is a different failure from the `adjudicated` one (issue
 * #1474): some check's attempt is newer than the one the verdict was made on (or
 * the check was not failing then) and failed in a concrete step other than the
 * verdict's. The same step failing again is the same failure, and so is a re-run
 * in which no step failed (a lost runner says nothing new about the code).
 *
 * `scope` says whose attempts are compared. `same-head` (the default) is the
 * #1474 question about one head's re-runs, where an attempt no newer than the
 * judged one *is* the judged one. `other-head` compares another head's failure
 * with a shared check failure episode's (issue #1492): attempt numbers count one
 * head's re-runs only, so they are not compared, and a concrete step other than
 * the episode's is a different failure whatever its attempt. A lost runner on
 * either side is no evidence there: an episode that opened on an attempt with no
 * failed step names no step to differ from, so it absorbs every head's failure of
 * that check, as an unsigned episode does. Read by both
 * `./approved-head-checks-rerun.ts` and `./shared-check-failure.ts`.
 */
export function failureMateriallyChanged(
	adjudicated: AdjudicatedFailureSignature,
	latest: AdjudicatedFailureSignature,
	scope: 'same-head' | 'other-head' = 'same-head',
): boolean {
	return latest.some(({ check, attempt, failedStep }) => {
		if (typeof failedStep !== 'string') return false;
		const judged = adjudicated.find((entry) => entry.check === check);
		if (!judged) return true;
		if (scope === 'other-head') {
			return typeof judged.failedStep === 'string' && failedStep !== judged.failedStep;
		}
		return attempt > judged.attempt && failedStep !== judged.failedStep;
	});
}
