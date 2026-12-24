/**
 * Agent-run failure classification — the reusable half of "detect a rate/usage
 * limit and retry the phase once quota is back" (issue #91).
 *
 * The harness ({@link ./agent-cli.ts}) treats a non-zero exit as a normal
 * resolved result and never inspects its output; every pipeline phase then turns
 * that into a generic `... exited with code N` error. That makes a transient
 * usage/session-limit hit — where the agent never got to do any work — look
 * identical to the agent running and producing something wrong, so the worker
 * fails the job terminally instead of waiting out the limit.
 *
 * This module is where the CLI-specific knowledge of *what a limit looks like*
 * lives, mirroring how {@link ./agent-cli.ts} owns the per-CLI flag quirks: it
 * reads an {@link AgentCliResult} and says whether the failure is a `rate-limit`
 * (retry later), a `timeout` (the harness killed it), an `auth` failure (the CLI
 * is logged out), or a plain `error`. For a rate-limit it also lifts the CLI's
 * own "resets …" hint out of the output and, best-effort, resolves it to an
 * absolute instant the worker can defer until.
 *
 * `auth` (issue #343) is classified so the run's headline says *why* — waiting
 * cannot restore a login, only a human logging the CLI in again can. Since issue
 * #1502 it no longer fails the run outright: the worker's own login is what is
 * retried, so the run is deferred on a small budget of its own while the dispatch
 * gate waits for that login (`../worker/automatic-retry-policy.ts`), and only a
 * spent budget fails it with that headline. It is recognised from a
 * CLI-owned banner in the terminal tail, or — for Claude — from the CLI's own
 * failed terminal `result` record, which is where current Claude Code reports an
 * expired login (`Failed to authenticate: this login reached its time limit …`,
 * issue #1478).
 *
 * One signal is deliberately read outside "the CLI exited non-zero": an account
 * quota the CLI reported in its *own* terminal failure record (issue #1013). `agy`
 * hit a 429, retried it internally, was cut by its own print timeout mid-retry and
 * **exited 0** with the quota verdict in its `result` event — so the exit code said
 * the run had succeeded, the phase walked on into delivery validation, and the
 * operator was told a hand-off was missing while the real cause (and a 16h39m reset
 * hint) sat in the captured output. {@link agentRunFailed} therefore consults that
 * verdict too, and {@link classifyAgentFailure} lets it outrank *how* the run
 * stopped, so the run defers until the quota is actually back and the worker's CLI
 * cool-down is recorded (issues #981/#988) instead of routing keeping an exhausted
 * account in service.
 */

import type { Checkpoint } from '../pipeline/checkpoint.js';
import type { AgentCliResult, ReportedAgentResult } from './agent-cli.js';

/** Why an agent run failed, from the worker's point of view. */
export type AgentFailureKind =
	| 'rate-limit'
	| 'capacity'
	| 'auth'
	| 'timeout'
	| 'aborted'
	| 'stalled'
	| 'error'
	| 'worktree-exists'
	/**
	 * This machine could not obtain the commit the phase's checkout has to be
	 * detached at (issue #1018, `CommitUnavailableError` in
	 * `../worktree/commit-availability.ts`), or the pull request branch a branch phase
	 * works on (issue #1401, its `BranchUnavailableError` / `BranchSyncUnavailableError`
	 * subclasses). A statement about the *worker*, not about the run: the commit or
	 * branch is typically on the remote and another enrolled machine can get it, so
	 * the run defers and the next attempt prefers a machine that has not already
	 * failed to get it (`../worker/eligibility-gate.ts`).
	 */
	| 'commit-unavailable'
	| 'blocked-recovery'
	/**
	 * The worker's transport session was lost and did not return within the grace,
	 * so the control plane settled the run from that signal (issue #859). Never
	 * produced by {@link classifyAgentFailure}: the transport-loss reap synthesizes it
	 * on the router (`../router/dispatch-results.ts`). Retried automatically after the
	 * delay its entry in `../worker/automatic-retry-policy.ts` declares (issue #1075).
	 */
	| 'transport-lost'
	/**
	 * An SCM or PM provider call answered with a server error — an HTTP 5xx, or a
	 * re-typed GraphQL internal error — anywhere in the phase (issue #1274,
	 * `../lib/provider-errors.ts`). The provider's own passing trouble, so the run
	 * defers on the ordinary retry floor and budget. Never produced by
	 * {@link classifyAgentFailure}: the phase failure classifiers raise it from the
	 * provider's error.
	 */
	| 'provider-unavailable';

export interface AgentFailure {
	kind: AgentFailureKind;
	/**
	 * The CLI's verbatim reset text, in whichever phrasing it used — `resets …`
	 * for most (e.g. `1:40pm (Europe/Warsaw)`), `try again at …` for Codex (e.g.
	 * `8:44 PM`, or `Nov 4th, 2026 7:35 AM`) — kept for logs/PR comments even when
	 * {@link retryAfter} can't be resolved.
	 */
	resetHint?: string;
	/**
	 * Best-effort absolute instant the limit resets: the reset the CLI reported
	 * itself ({@link AgentCliResult.rateLimitResetAt}) when it has one, else
	 * parsed from {@link resetHint} — Codex's zone-less hint in the worker host's
	 * own zone, which is the clock Codex printed it in. Undefined when neither is
	 * available — the hint carries no timezone it can be read in, or can't be
	 * parsed — and the caller falls back to a default backoff.
	 */
	retryAfter?: Date;
	/**
	 * The CLI's own self-timeout notice, verbatim, when this `timeout` is one the
	 * *CLI* imposed rather than one SWARM's own `timeoutMs` fired (issue #1000).
	 * Two things read it: the message, so `runs.error`, the dashboard run row and
	 * the PR comment all name the cause instead of the missing hand-off it led to;
	 * and the deferrable rule, which cannot use its usual "non-zero exit ⇒
	 * genuinely interrupted" proxy here — a self-timing-out CLI exits 0 by
	 * construction.
	 */
	cliSelfTimeout?: string;
}

/**
 * Error thrown by a pipeline phase when its agent run failed, carrying the
 * {@link AgentFailure} classification so the worker's consumer can tell a
 * transient rate-limit (defer + retry) apart from a terminal failure without
 * re-parsing a message string.
 */
export class AgentRunError extends Error {
	readonly failure: AgentFailure;
	/**
	 * The failed run's captured result (stdout/stderr, exit code, timing), so the
	 * worker can persist a failed run's output without re-parsing the message.
	 * Optional because the ~10 synthetic `new AgentRunError(msg, failure)` throws
	 * in tests don't have one; in production the error is only ever built via
	 * {@link agentRunError}, which always forwards the `result` it classified, so
	 * `.agent` is populated for every real failure.
	 *
	 * Typed as a {@link ReportedAgentResult} because the control plane rebuilds this
	 * error from a worker's terminal frame (`../router/dispatcher.ts`) and so carries
	 * only what that frame *reported* — a field an older worker's frame omits stays
	 * unset rather than being defaulted into a placeholder on the run row (issue
	 * #596). A locally captured run always fills every field.
	 */
	readonly agent?: ReportedAgentResult;
	/**
	 * The Tier 2 checkpoint (`docs/CHECKPOINTS.md`) the stopped run left in its
	 * worktree, when that worktree is somewhere the process handling this error
	 * cannot read it: a federated worker parses the file itself and reports it in its
	 * deferral frame (`../transport/protocol.ts`), and the control plane rebuilds the
	 * error with it here. The in-process worker leaves it unset and reads the file
	 * from the checkout it owns — see `deferAgentRunError` (`../worker/consumer.ts`),
	 * which treats the two sources identically from there on.
	 */
	readonly checkpoint?: Checkpoint;
	constructor(
		message: string,
		failure: AgentFailure,
		agent?: ReportedAgentResult,
		checkpoint?: Checkpoint,
	) {
		super(message);
		this.name = 'AgentRunError';
		this.failure = failure;
		this.agent = agent;
		this.checkpoint = checkpoint;
	}
}

// The distinctive shapes of an agent CLI's own usage/session-limit banner. Kept
// deliberately tight: an ordinary failed run whose output merely *discusses*
// rate limiting (say, a review of code about it) must not be misread as the CLI
// itself being limited. Only the literal "you've hit your … limit" phrasing
// stands on its own; the softer signals — a bare "usage limit" mention, or an
// HTTP `429`/"too many requests" — fire only when a "resets …" line co-occurs.
// Classification only trusts the terminal output window, and the softer
// signals retain this co-occurrence gate as an additional guard against CI logs
// or reviewed code that discusses HTTP 429 handling.
// The banner names its limit either by kind ("session", "usage", "rate") or, as
// Claude Code now words it, by the window it covers — "You've hit your 5-hour
// limit · resets 3:40pm (Europe/Warsaw)" (issue #1196), or a weekly one. The
// qualifier is a closed vocabulary rather than any word, so an agent's own
// "you've hit your recursion limit" stays unmatched.
const LIMIT_BANNER_RE =
	/(?:you've|you have)\s+hit\s+your\s+(?:session|usage|rate|\d+[-\s]?(?:hour|day|week)|hourly|daily|weekly|monthly)\s+limit/i;
const USAGE_LIMIT_RE = /\b(?:session|usage|rate)[\s-]?limit\b/i;
const RATE_HTTP_RE = /\b(?:429|too many requests)\b/i;
const RESET_RE = /resets?\s+([^\n]+)/i;
// Codex names its reset in its own phrasing — `try again at 8:44 PM`, not
// "resets …" — so RESET_RE never sees it. Read only out of Codex's structural
// failure record (below), never out of free text. The wording names no timezone:
// it is the wall clock of the machine Codex runs on, so parseCodexReset resolves it
// in this host's own zone (issue #1265).
const CODEX_RESET_RE = /try\s+again\s+at\s+([^\n]+)/i;
// The two shapes that hint takes, both observed live on 2026-10-31 (issue #1265):
// a bare clock time for a short limit (`7:15 PM`), and a date in front of it for a
// longer one (`Nov 4th, 2026 7:35 AM`). Both are anchored at the start of the hint,
// so a stray number elsewhere in it is never read as an hour.
const CODEX_TIME_RESET_RE = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
const CODEX_DATED_RESET_RE =
	/^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
const MONTH_PREFIXES = [
	'jan',
	'feb',
	'mar',
	'apr',
	'may',
	'jun',
	'jul',
	'aug',
	'sep',
	'oct',
	'nov',
	'dec',
];
// The furthest out a dated Codex reset is believed: a weekly allowance plus a day
// of slack. Anything later is far likelier a misread than a real reset, and a
// wrong guess is worse than the default backoff.
const MAX_CODEX_RESET_HORIZON_MS = 8 * 24 * 60 * 60 * 1000;
// Codex reports selected-model saturation separately from account quota.
const CODEX_CAPACITY_RE = /selected model is at capacity/i;
// Claude / Claude Code surface Anthropic's transient 529 overload — a documented
// temporary-capacity response (platform.claude.com/docs/en/api/errors §529) — as
// an `API Error: 529 Overloaded` banner, or with the raw `overloaded_error` type
// from the JSON error body; Claude Code's retry path prints one such line per
// attempt before giving up (code.claude.com/docs/en/errors). All forms name
// "overloaded", so we anchor on that word — a `529` immediately paired with
// "overloaded", or the literal `overloaded_error` type token — never a bare 529,
// which reviewed code, tool output, or an unrelated log can mention innocuously.
const CLAUDE_CAPACITY_RE = /\b529\s+overloaded\b|\boverloaded_error\b/i;
// The distinctive, CLI-owned forms of an agent CLI's "you are not authenticated"
// banner (issue #343). These are matched only in the terminal output window.
// Broad prose such as "not logged in", "invalid API key", and "failed to
// authenticate" is deliberately excluded: a review or CI log can use those
// phrases without the agent CLI itself being logged out. The real observed
// banners remain covered by their `/login`, OAuth-session, or
// `authentication_error` marker. Like a login banner, they are provider-generic
// rather than tied to a particular CLI.
const AUTH_BANNER_RE =
	/\brun \/login\b|\boauth session expired\b|\bsession expired and could not be refreshed\b|\bauthentication_error\b/i;
// Claude's terminal `result` stream event is rendered as a single
// `Claude run failed (…)` line ({@link ./claude-stream.ts}). That line is a
// structural signal — it exists only because the CLI itself reported the run
// as failed — so a 429/`rate_limit_error` inside it is trusted on its own,
// without the "resets …" co-occurrence the softer free-text signals need. So is
// the limit banner itself: a subscription account's usage limit arrives there
// with no status code at all (`Claude run failed (success): You've hit your
// 5-hour limit · …`, issue #1196).
const CLAUDE_RATE_LIMIT_ERROR_RE = /\b429\b|\brate_limit_error\b/i;
// Claude's "you are not authenticated" verdict inside that same structural
// `Claude run failed (…)` record (issue #1478). Current Claude Code reports an
// expired login there as `Failed to authenticate: this login reached its time
// limit … Run \`claude auth login\` … or use \`claude setup-token\` and set
// CLAUDE_CODE_OAUTH_TOKEN …`, none of which {@link AUTH_BANNER_RE} names. The
// record exists only because the CLI itself reported the run as failed, so the
// broad "failed to authenticate" phrase is safe *here*, exactly as a bare 429 is
// for {@link CLAUDE_RATE_LIMIT_ERROR_RE}; it stays out of the free-text tail scan,
// where a reviewed diff, CI log or SWARM's own docs can quote it (#343).
const CLAUDE_AUTH_FAILURE_RE =
	/\bfailed to authenticate\b|\bclaude auth login\b|\bclaude setup-token\b|\bCLAUDE_CODE_OAUTH_TOKEN\b|\blogin reached its time limit\b|\bauthentication_error\b|\bnot logged in\b|\brun \/login\b/i;
// agy's terminal `result` event reports its own `status`, rendered as a single
// `Antigravity run failed (…)` line ({@link ./antigravity-stream.ts}). Like
// Claude's, that line is structural — it exists only because the CLI itself
// reported the run as failed — so a quota signal inside it is trusted without
// the "resets …" co-occurrence free text needs. agy's exact quota wording is
// *unverified* (only `status:"ERROR"` from a bad `--model` was observed live),
// so the token set stays narrow and structural-only: a miss degrades to
// `error`, a terminal failure, never to a false rate-limit defer.
const ANTIGRAVITY_RATE_LIMIT_ERROR_RE = /\b429\b|\brate_limit\w*\b|\bresource_exhausted\b/i;
// Unstructured provider errors are terminal output; borrowed task/code/CI text
// lives earlier in the transcript. Fifteen non-empty lines comfortably contain
// real banners while keeping those unrelated body matches out of classification.
// Codex's machine-readable error events are an exception: their explicit shape
// lets us safely recognise a capacity failure anywhere in the transcript.
const TERMINAL_TAIL_LINES = 15;
// A clock time optionally followed by a parenthesised IANA timezone, e.g.
// `1:40pm (Europe/Warsaw)` or `13:40 (Europe/Warsaw)`.
const RESET_TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b(?:[^\n(]*\(([^)]+)\))?/i;
// A *relative* reset — `in 16h39m20s` — which is how `agy` names one (observed
// live on run 8656fb88-9049-46a2-ab3b-f2ebfa393f2d, issue #1013; it is Go's own
// `time.Duration` rendering, agy being a Go binary). Unlike a wall-clock hint this
// needs no timezone to resolve, so it is the one phrasing that always reaches
// `retryAfter`. Anchored on a leading `in` and on digits immediately followed by
// their unit, so prose that merely starts with a number ("in 3 minutes", "in a
// while") matches nothing and falls through to the wall-clock reader; a trailing
// sentence (`in 16h39m20s. Please upgrade …`) is ignored rather than rejected.
const RELATIVE_RESET_RE = /^in\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)\b/i;
const DURATION_PART_RE = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
const DURATION_UNIT_MS: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1 };

function terminalTail(output: string): string {
	return output
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(-TERMINAL_TAIL_LINES)
		.join('\n');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * Codex emits newline-delimited JSON events. Unlike a human-readable capacity
 * banner, these records remain trustworthy even when later stream messages
 * push them out of the terminal-output window.
 *
 * This decodes the same `error` / `turn.failed` events `codexFailureMessage`
 * ({@link ./usage.ts}) does, deliberately: the two read different **windows**.
 * This scans {@link AgentCliResult.rawStdout} — the latched *head* — while
 * `codexFailure` is parsed from the same captured text usage is, which on a
 * truncated run is the rolling *tail*. Collapsing them would silently move
 * issue #142's capacity detection to a different input.
 */
function hasCodexCapacityEvent(output: string): boolean {
	return output.split('\n').some((line) => {
		try {
			const event = asRecord(JSON.parse(line));
			if (!event) return false;

			if (event.type === 'error') return CODEX_CAPACITY_RE.test(String(event.message ?? ''));
			if (event.type !== 'turn.failed') return false;

			const error = asRecord(event.error);
			return CODEX_CAPACITY_RE.test(String(error?.message ?? ''));
		} catch {
			return false;
		}
	});
}

/** Compute a timezone's UTC offset (ms) at a given instant via the Intl trick. */
function tzOffsetMs(instant: Date, timeZone: string): number {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone,
		hourCycle: 'h23',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	}).formatToParts(instant);
	const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
	const asUtc = Date.UTC(
		get('year'),
		get('month') - 1,
		get('day'),
		get('hour'),
		get('minute'),
		get('second'),
	);
	return asUtc - instant.getTime();
}

/** The UTC instant whose wall-clock reading in `timeZone` is the given Y-M-D H:M. */
function zonedWallTimeToUtc(
	year: number,
	month1: number,
	day: number,
	hour24: number,
	minute: number,
	timeZone: string,
): Date {
	const naiveUtc = Date.UTC(year, month1 - 1, day, hour24, minute, 0);
	return new Date(naiveUtc - tzOffsetMs(new Date(naiveUtc), timeZone));
}

/**
 * The quota message in Codex's own terminal failure record — a top-level `error`
 * event, or the `turn.failed` that ends a failed turn ({@link ./usage.ts}) — or
 * `undefined` when this run has no such record or it names no limit.
 *
 * Like Claude's failed `result` and agy's non-`SUCCESS` `status`, that record
 * exists only because the CLI itself reported the run as failed, so a quota
 * signal inside it is trusted without the "resets …" co-occurrence free text
 * needs; the same {@link USAGE_LIMIT_RE}/{@link RATE_HTTP_RE} tokens are safe
 * here because the structure is the gate. Confirmed live on run
 * e5c74d0d-de8b-4b74-8f15-dafe09a02882: "You've hit your usage limit. … try
 * again at 8:44 PM." Before issue #963 Codex had no such channel, so whether a
 * quota hit was recognised at all depended on whether the agent happened to
 * speak first — its `error` events never reach the terminal tail, which for
 * Codex reads the normalized `logText` rather than the raw stream.
 *
 * Returns the message rather than a boolean so the caller can lift Codex's own
 * reset hint out of the same text it just trusted.
 */
function codexRateLimitMessage(result: AgentCliResult): string | undefined {
	if (result.cli !== 'codex') return undefined;
	const message = result.codexFailure?.message;
	if (message === undefined) return undefined;
	return USAGE_LIMIT_RE.test(message) || RATE_HTTP_RE.test(message) ? message : undefined;
}

/**
 * The message of Claude's own failed terminal `result` record when that record
 * names an account limit — a 429/`rate_limit_error` in its subtype or text, or
 * the limit banner itself — else `undefined`. Structural for the reason Codex's
 * record is ({@link codexRateLimitMessage}), and returned as the message so the
 * caller reads the reset out of the record it trusted rather than out of
 * whichever "reset" the terminal tail happens to mention first.
 */
function claudeRateLimitMessage(result: AgentCliResult): string | undefined {
	if (result.cli !== 'claude' || result.claudeFailure === undefined) return undefined;
	const { subtype = '', message = '' } = result.claudeFailure;
	return CLAUDE_RATE_LIMIT_ERROR_RE.test(subtype) ||
		CLAUDE_RATE_LIMIT_ERROR_RE.test(message) ||
		LIMIT_BANNER_RE.test(message)
		? message
		: undefined;
}

/**
 * Whether Claude's own failed terminal `result` record says the CLI is not
 * authenticated (issue #1478). Structural for the reason
 * {@link claudeRateLimitMessage} is: only the CLI writes that record, so text a
 * run merely quotes — a reviewed diff, a CI log — can never satisfy it.
 */
function claudeAuthFailure(result: AgentCliResult): boolean {
	if (result.cli !== 'claude' || result.claudeFailure === undefined) return false;
	const { subtype = '', message = '' } = result.claudeFailure;
	return CLAUDE_AUTH_FAILURE_RE.test(subtype) || CLAUDE_AUTH_FAILURE_RE.test(message);
}

/** A CLI-owned auth banner in the terminal tail, or Claude's structural verdict. */
function isAuthFailure(result: AgentCliResult, tail: string): boolean {
	return AUTH_BANNER_RE.test(tail) || claudeAuthFailure(result);
}

/**
 * Codex's own reset phrasing, trimmed of the sentence's trailing period. Read
 * only from its structural failure record, never from free text.
 */
function codexResetHint(message: string): string | undefined {
	return CODEX_RESET_RE.exec(message)?.[1]?.trim().replace(/\.$/, '') || undefined;
}

/**
 * Resolve a relative "resets …" hint like `in 16h39m20s` to the instant that
 * duration lands on, or undefined when the hint is not one. Needs no timezone,
 * which is what makes it the phrasing that reliably reaches `retryAfter` — a
 * zone-less `resets …` wall clock never can (issue #1013).
 */
function parseRelativeReset(hint: string, now: Date): Date | undefined {
	const match = RELATIVE_RESET_RE.exec(hint.trim());
	if (!match?.[1]) return undefined;
	let total = 0;
	for (const [, amount, unit] of match[1].matchAll(DURATION_PART_RE)) {
		total += Number(amount) * (DURATION_UNIT_MS[unit.toLowerCase()] ?? 0);
	}
	// A zero-length wait is no reset at all; leave the caller on its default
	// backoff rather than scheduling a retry for this instant.
	return total > 0 ? new Date(now.getTime() + total) : undefined;
}

/**
 * Resolve a "resets …" hint to an absolute instant: either the duration it names
 * ({@link parseRelativeReset}) or the next occurrence of the wall-clock time it
 * names ({@link parseWallClockReset}).
 */
function parseRetryAfter(hint: string, now: Date): Date | undefined {
	return parseRelativeReset(hint, now) ?? parseWallClockReset(hint, now);
}

/**
 * Resolve a "resets …" hint like `1:40pm (Europe/Warsaw)` to the next instant
 * that wall-clock time occurs in that timezone, relative to `now`. Returns
 * undefined if the hint lacks a timezone or anything fails to parse — the reset
 * time is unknowable without the zone, and a wrong guess is worse than a
 * default backoff. Never throws (an invalid timezone makes Intl throw).
 */
function parseWallClockReset(hint: string, now: Date): Date | undefined {
	try {
		const match = RESET_TIME_RE.exec(hint);
		if (!match) return undefined;
		const [, rawHour, rawMinute, meridiem, timeZone] = match;
		if (!timeZone) return undefined;
		const time = clockTime(rawHour, rawMinute, meridiem);
		return time ? nextWallClockOccurrence(time.hour, time.minute, now, timeZone) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolve Codex's `try again at …` hint (issue #1265) — `7:15 PM`, or the dated
 * `Nov 4th, 2026 7:35 AM` it prints for a longer limit — in `timeZone`. Codex names
 * no zone because it prints the wall clock of the machine it runs on, and this code
 * runs on the worker that spawned it, so the caller passes this host's own zone
 * ({@link hostTimeZone}). Only Codex's hint gets that reading: another CLI's
 * zone-less `resets …` stays unresolved ({@link parseWallClockReset}), because
 * nothing establishes that it, too, is in the host's zone.
 *
 * A bare time is its next occurrence, exactly as a zoned `resets …` hint is. A
 * dated one is that date: one that does not exist (`Feb 30th`), or lies more than
 * {@link MAX_CODEX_RESET_HORIZON_MS} away, is no reset at all, while one already
 * past is returned as is and the retry policy floors it. Never throws (an invalid
 * timezone makes Intl throw).
 */
function parseCodexReset(hint: string, now: Date, timeZone: string): Date | undefined {
	try {
		const dated = CODEX_DATED_RESET_RE.exec(hint);
		if (dated) {
			const [, rawMonth, rawDay, rawYear, rawHour, rawMinute, meridiem] = dated;
			const month1 = MONTH_PREFIXES.indexOf(rawMonth.toLowerCase()) + 1;
			const day = Number(rawDay);
			const year = Number(rawYear);
			const time = clockTime(rawHour, rawMinute, meridiem);
			// Date.UTC rolls an impossible day over into the next month; catching that
			// is what rejects `Feb 30th`.
			const calendar = new Date(Date.UTC(year, month1 - 1, day));
			if (month1 === 0 || !time || calendar.getUTCMonth() !== month1 - 1) return undefined;
			const target = zonedWallTimeToUtc(year, month1, day, time.hour, time.minute, timeZone);
			if (Number.isNaN(target.getTime())) return undefined;
			return target.getTime() - now.getTime() > MAX_CODEX_RESET_HORIZON_MS ? undefined : target;
		}

		const timeOnly = CODEX_TIME_RESET_RE.exec(hint);
		if (!timeOnly) return undefined;
		const time = clockTime(timeOnly[1], timeOnly[2], timeOnly[3]);
		return time ? nextWallClockOccurrence(time.hour, time.minute, now, timeZone) : undefined;
	} catch {
		return undefined;
	}
}

/** This process's own IANA zone — the clock a CLI it spawned prints a local time in. */
function hostTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** A matched `h[:mm] [am|pm]` as a 24-hour clock time, or undefined when out of range. */
function clockTime(
	rawHour: string,
	rawMinute: string | undefined,
	meridiem: string | undefined,
): { hour: number; minute: number } | undefined {
	let hour = Number(rawHour);
	const minute = rawMinute ? Number(rawMinute) : 0;
	if (meridiem) {
		const pm = meridiem.toLowerCase() === 'pm';
		if (hour === 12) hour = pm ? 12 : 0;
		else if (pm) hour += 12;
	}
	return hour > 23 || minute > 59 ? undefined : { hour, minute };
}

/** The next instant, after `now`, whose wall-clock reading in `timeZone` is `hour:minute`. */
function nextWallClockOccurrence(hour: number, minute: number, now: Date, timeZone: string): Date {
	// Today's date *in the target zone* — the reset time is a wall clock there.
	const dateParts = new Intl.DateTimeFormat('en-US', {
		timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).formatToParts(now);
	const get = (type: string): number => Number(dateParts.find((p) => p.type === type)?.value);
	let target = zonedWallTimeToUtc(get('year'), get('month'), get('day'), hour, minute, timeZone);
	// A reset that already passed today means the next occurrence is tomorrow.
	// Adding a fixed 24h (rather than re-deriving tomorrow's wall time) can skew
	// the instant by an hour across a DST boundary — harmless here: the reset is
	// only a hint, and the consumer buffers + clamps the delay.
	if (target.getTime() <= now.getTime()) {
		target = new Date(target.getTime() + 24 * 60 * 60 * 1000);
	}
	return target;
}

/**
 * Whether the CLI's *own* terminal failure record names an account quota: Claude's
 * failed `result` event, Antigravity's non-`SUCCESS` `status`, or Codex's
 * `error`/`turn.failed` record. Structural rather than free text — the record
 * exists only because the CLI itself reported the run as failed *with* that
 * reason, so it cannot be transcript text the agent merely quoted, and it needs no
 * "resets …" co-occurrence to be trusted.
 *
 * That distinction is what makes this the one quota signal read outside a
 * known-failed run (issue #1013): {@link agentRunFailed} consults it on a run that
 * exited **0**, and {@link classifyAgentFailure} lets it outrank *how* the run
 * stopped. The free-text branch stays confined to runs already known to have
 * failed, where borrowed 429/"resets …" prose is the risk the co-occurrence gate
 * guards against.
 */
function structuralRateLimit(result: AgentCliResult): boolean {
	if (result.cli === 'claude') return claudeRateLimitMessage(result) !== undefined;
	if (result.cli === 'antigravity')
		return (
			result.antigravityFailure !== undefined &&
			(ANTIGRAVITY_RATE_LIMIT_ERROR_RE.test(result.antigravityFailure.status ?? '') ||
				ANTIGRAVITY_RATE_LIMIT_ERROR_RE.test(result.antigravityFailure.message ?? ''))
		);
	return codexRateLimitMessage(result) !== undefined;
}

/**
 * The reset text of a run already classified rate-limited. The CLI's own failure
 * record names its reset first when it carries one — Claude's "resets …", Codex's
 * `try again at …` — because the terminal tail's first "reset" can be an earlier
 * line of the agent's own work (issue #1196, and the same for Codex, whose
 * `stdout` keeps its `agent_message` text). The tail's shared "resets …" match
 * is read only when no record names one. `codex` says which one was chosen,
 * because only Codex's is read in the host's zone ({@link parseCodexReset}); a
 * hint either reader leaves unresolved keeps `retryAfter` undefined and the
 * consumer on its default backoff, never a downgraded classification.
 */
function rateLimitResetHint(
	result: AgentCliResult,
	tailResetMatch: RegExpExecArray | null,
): { text: string; codex: boolean } | undefined {
	const claudeMessage = claudeRateLimitMessage(result);
	const claudeHint = claudeMessage ? RESET_RE.exec(claudeMessage)?.[1]?.trim() : undefined;
	if (claudeHint) return { text: claudeHint, codex: false };
	const codexMessage = codexRateLimitMessage(result);
	const codexHint = codexMessage ? codexResetHint(codexMessage) : undefined;
	if (codexHint) return { text: codexHint, codex: true };
	const tailHint = tailResetMatch?.[1]?.trim();
	return tailHint ? { text: tailHint, codex: false } : undefined;
}

/** The instant a {@link rateLimitResetHint} names, read by whichever parser owns its phrasing. */
function resolveResetHint(
	hint: { text: string; codex: boolean } | undefined,
	now: Date,
	timeZone: string,
): Date | undefined {
	if (hint === undefined) return undefined;
	return hint.codex ? parseCodexReset(hint.text, now, timeZone) : parseRetryAfter(hint.text, now);
}

/**
 * Classify a failed agent run. `now` and `timeZone` — the host zone Codex's
 * zone-less reset is read in — are injectable so the reset-time parse is
 * deterministic under test.
 *
 * A timed-out run is a `timeout` — the harness killing it is the authoritative
 * cause — **unless the CLI had already reported an exhausted account quota**
 * ({@link structuralRateLimit}, issue #1013): a run that spent its whole budget
 * retrying a 429 stopped because the account is out of quota, and calling that a
 * timeout defers it with no reset instant and records no CLI cool-down, so routing
 * keeps sending Antigravity work to a machine that has none.
 * Next, a run the harness's `signal` cancelled is `aborted` — this is the worker's
 * own shutdown (e.g. a dev `--watch` restart, or a graceful SIGTERM/SIGINT)
 * deliberately killing an in-flight run, not the agent failing on its own, and it
 * outranks even a quota verdict: an aborted run's stdout/stderr is typically empty
 * or cut off mid-line, so nothing read out of it is trustworthy (confirmed live: a
 * `claude` run killed this way exited 143 with empty output and `signal: null`,
 * since it trapped SIGTERM and called `process.exit` itself rather than being torn
 * down by the OS — {@link AgentCliResult.aborted} exists precisely because
 * `result.signal` can't be trusted to reflect this).
 * Next, a run whose CLI capped *itself* — agy's print-mode timeout, which it
 * announces on stderr while exiting 0 (issue #1000) — is a `timeout` too, and
 * carries the CLI's own notice so the message can name it; a reported quota
 * outranks this for the same reason it outranks SWARM's own kill, and the observed
 * run carried both.
 * Next, a provider-capacity error is `capacity`, matched per CLI so one CLI's
 * provider error can't be triggered by another CLI merely quoting or discussing
 * the text: Codex's structured `error` / `turn.failed` events anywhere in its
 * output, or its terminal `selected model is at capacity` banner; and Claude's
 * terminal `529 Overloaded` / `overloaded_error` banner. Capacity keeps its
 * priority over a quota reading of the same run (issue #142) — the two share an
 * HTTP status but not a disposition — which is why a capacity match suppresses
 * the quota signal outright rather than merely being checked after it.
 * A recognisable terminal limit banner is then a `rate-limit`, as is the
 * structural quota verdict above.
 * Then a CLI's own "not authenticated" banner in the terminal tail, or Claude's
 * own structural failure record naming one (issue #1478), is `auth` — checked
 * before the trailing stall marker so an unauthenticated run is never deferred as a
 * stall and resumed onto a login only a human can restore; its own deferral waits for
 * that login instead (issue #1502). Otherwise a stalled run is classified as `stalled`, and
 * everything else is a plain `error`.
 */
export function classifyAgentFailure(
	result: AgentCliResult,
	now: Date = new Date(),
	timeZone: string = hostTimeZone(),
): AgentFailure {
	const output = `${result.stdout}\n${result.stderr}`;
	const trimmed = output.trim();
	const tail = terminalTail(output);

	const isCapacity =
		(result.cli === 'codex' &&
			(hasCodexCapacityEvent(result.rawStdout ?? output) || CODEX_CAPACITY_RE.test(tail))) ||
		(result.cli === 'claude' && CLAUDE_CAPACITY_RE.test(tail));
	// Resolved up front because it is read *before* the two stop reasons below, not
	// only after them (issue #1013).
	const hasStructuralRateLimit = !isCapacity && structuralRateLimit(result);

	if (result.timedOut && !hasStructuralRateLimit) return { kind: 'timeout' };
	if (result.aborted) return { kind: 'aborted' };
	// The CLI ended its own turn (issue #1000). Structural — the notice exists only
	// because the CLI itself wrote it — so it is trusted with no co-occurrence gate,
	// exactly like the three terminal failure records read below.
	if (result.cliSelfTimeout !== undefined && !hasStructuralRateLimit)
		return { kind: 'timeout', cliSelfTimeout: result.cliSelfTimeout };

	if (isCapacity) return { kind: 'capacity' };

	const resetMatch = RESET_RE.exec(tail);
	const isRateLimited =
		hasStructuralRateLimit ||
		LIMIT_BANNER_RE.test(tail) ||
		((USAGE_LIMIT_RE.test(tail) || RATE_HTTP_RE.test(tail)) && resetMatch !== null);

	if (isRateLimited) {
		const hint = rateLimitResetHint(result, resetMatch);
		return {
			kind: 'rate-limit',
			resetHint: hint?.text,
			// The CLI's own reported reset instant wins over the parsed hint: it is
			// exact, where a hint without a timezone can't be resolved at all.
			retryAfter: result.rateLimitResetAt ?? resolveResetHint(hint, now, timeZone),
		};
	}

	// An unauthenticated CLI: no amount of waiting on a timer restores a login, so
	// its deferral (issue #1502) waits for the login itself, in the dispatch gate,
	// and the headline names it. Rate-limit signals return above because a structural quota result
	// or terminal limit banner is more specific; auth still outranks the generic
	// trailing stall marker below. `aborted` still wins above both, and so does a
	// timeout that carried no structural quota verdict.
	if (isAuthFailure(result, tail)) return { kind: 'auth' };

	// The CLI's own give-up-waiting phrasing (matched case-insensitively). Checked
	// after timeout/abort and recognised provider conditions, so a trailing stall
	// marker cannot hide a rate-limit or capacity banner. We match narrowly: only
	// when the phrase is the entire output or its trailing line, to avoid false
	// positives from borrowed text (e.g. CI logs in respond-to-ci).
	if (/timeout waiting for response$/i.test(trimmed)) return { kind: 'stalled' };

	return { kind: 'error' };
}

/**
 * The reason marker each recognised kind splices into the phase's message. A
 * kind absent from the table (a plain `error`, or a non-agent kind like
 * `worktree-exists`) leaves the stem as the phase built it.
 */
const FAILURE_REASONS: Partial<Record<AgentFailureKind, string>> = {
	timeout: ' (timed out)',
	'rate-limit': ' (rate limited)',
	capacity: ' (model at capacity)',
	aborted: ' (aborted)',
	stalled: ' (stalled)',
	auth: ' (authentication failed)',
};

/**
 * What the operator reads when Claude's CLI is not authenticated (issue #1478):
 * the cause, and how to restore it. Exported so the dashboard heads the run's
 * failure callout with the same words `runs.error` carries.
 */
export const CLAUDE_AUTH_REQUIRED = 'Claude requires authentication';
export const CLAUDE_AUTH_RECOVERY =
	'run `claude auth login` on the worker host, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs';

/**
 * Build the {@link AgentRunError} a pipeline phase throws for a run
 * {@link agentRunFailed} rejected. `prefix` is the phase-specific stem (`Review
 * agent (claude) exited with code 1`) and `tail` its suffix (` for PR #90`); this
 * splices in a reason marker so the message reads `… exited with code 1 (rate
 * limited) for PR #90`, and attaches the classification for the consumer to act
 * on.
 */
export function agentRunError(
	result: AgentCliResult,
	prefix: string,
	tail = '',
	now: Date = new Date(),
): AgentRunError {
	const failure = classifyAgentFailure(result, now);
	// A CLI that timed *itself* out replaces the bare `(timed out)` marker with its
	// own words (issue #1000), so the cause travels all the way into `runs.error`
	// and the PR comment instead of only into `run_output_events`: the operator
	// reads `(CLI timed out: [agy] print timeout after 5m0s …)` rather than having
	// to query Postgres to find out why a hand-off was never written.
	// A Claude auth failure names the CLI and its recovery (issue #1478) rather than
	// the generic marker other CLIs keep, whichever banner it was recognised from:
	// the older `/login` banners share the cause and the cure.
	const reason = failure.cliSelfTimeout
		? ` (CLI timed out: ${failure.cliSelfTimeout})`
		: failure.kind === 'auth' && result.cli === 'claude'
			? ` (${CLAUDE_AUTH_REQUIRED}: ${CLAUDE_AUTH_RECOVERY})`
			: (FAILURE_REASONS[failure.kind] ?? '');
	return new AgentRunError(`${prefix}${reason}${tail}`, failure, result);
}

/**
 * Whether this run must be treated as a failed one by a phase's post-run gate.
 * A non-zero exit is the long-standing rule; a CLI that ended its own turn is the
 * first addition (issue #1000) — it exits **0** with partial output, so the exit
 * code alone reads it as a finished run, and the phase walks on to a hand-off the
 * agent never got to write and reports the missing file instead of the timeout
 * that caused it.
 *
 * A CLI that reported an exhausted account quota in its own terminal failure
 * record is the second (issue #1013), and for the same reason: `agy` retried a 429
 * internally, was cut mid-retry, and still exited 0 with that verdict in its
 * `result` event. Only the **structural** verdict counts here
 * ({@link structuralRateLimit}) — this gate also runs on runs that genuinely
 * succeeded, and free-text 429/"resets …" prose in a healthy run's transcript must
 * never turn it into a deferred one.
 *
 * Phases call this *before* reading any hand-off, which is what makes the
 * detection independent of one being absent: a delivery-validation error cannot
 * mask a cause the run's own output already named, and a CLI that self-terminates
 * or runs out of quota after writing its hand-off is stopped at the same gate and
 * reported just as honestly.
 */
export function agentRunFailed(result: AgentCliResult): boolean {
	return (
		result.exitCode !== 0 || result.cliSelfTimeout !== undefined || structuralRateLimit(result)
	);
}
