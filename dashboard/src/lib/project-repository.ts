/**
 * Reading and editing a project's repository list from the dashboard (issue #684).
 *
 * `projects.list` / `projects.getById` serve the **record** — the project with its
 * `repositories` list — because the dashboard is the config-management surface. Every
 * *incidental* read (a PR link, a worker roster, a runs-table column) wants one
 * repository, so it goes through {@link projectRepo} rather than indexing the list at
 * the call site.
 *
 * That leaves one place naming the assumption those incidental reads make: they show
 * the project's **default** repository, its first entry. Phase 2 lifted the one-entry
 * cap, so that is a genuine narrowing rather than "the only entry" — which is fine for
 * the surfaces using it, because each one is describing the *project* rather than a
 * specific piece of work. Anything describing work reads the repository that work
 * recorded instead: a run's own `repository` column (issue #691), a queued dispatch's
 * `repo`.
 *
 * The rest of this module is the list editor (phase 3): the projection onto editable
 * rows, the add/remove/reorder/patch mutations it drives, the two rules the screen
 * enforces client-side (at least one entry, no repository twice), and the dirty check
 * and payload its Save uses. Kept out of the route component so they can be
 * unit-tested, mirroring `dashboard/src/lib/agent-targets.ts`. *Where* that editor
 * renders is not this module's concern and has moved once — the General tab in issue
 * #700, the Source Control tab in issue #729, under the provider the repositories live
 * on — with nothing here changing either time.
 */

import type { ReviewChecksPolicy } from '../../../src/config/schema.js';
import {
	branchPatternFromPrefix,
	DEFAULT_BRANCH_PREFIX,
} from '../../../src/pipeline/branch-pattern.js';
import {
	DEFAULT_COMMIT_SUBJECT_MAX_LENGTH,
	DEFAULT_COMMIT_SUBJECT_PATTERN,
} from '../../../src/pipeline/commit-subject-pattern.js';
import { SCM_REPO_COORDINATES } from '../../../src/scm/repo-coordinates.js';
import type { ScmType } from '../../../src/scm/types.js';

/** The narrow shape these helpers need — anything carrying the repository list. */
interface ProjectWithRepositories {
	repositories?: Array<{ repo: string }>;
}

/**
 * One repository entry as the projects API reads and writes it
 * (`ProjectRepositorySchema`).
 *
 * No `scm`: a project has **one** SCM provider and every repository it owns lives on
 * it (issue #727). The field existed here between issues #700 and #727, and the
 * credential model is what made it incoherent rather than merely unnecessary — the
 * Source Control tab edits `credentials.scm[<project.scm>]` alone, so an overridden
 * provider's credentials had nowhere to be entered. A stored one is ignored
 * server-side, and a save from this screen drops it.
 */
export interface RepositoryEntry {
	repo: string;
	baseBranch?: string;
	/**
	 * The legacy task-branch prefix. No longer edited here (issue #1241) — it is
	 * carried through exactly as stored, absent included (issue #1250), because it is
	 * still the pattern of an entry stating none and its `<prefix><id>` shape stays
	 * recognised for pull requests whose run stored no branch. Absent means `issue-`.
	 */
	branchPrefix?: string;
	/** How this repository names its task branches (issue #1241). Unset means `<branchPrefix>{issue_key}`. */
	branchPattern?: string;
	/**
	 * How this repository words its commit subjects and pull request titles (issue
	 * #1242). Unset means `{work_type}: {subject}` with pull requests titled by their card.
	 */
	commitSubjectPattern?: string;
	/** The rendered subject length the pattern editor warns above (issue #1242). Unset means 72. */
	commitSubjectMaxLength?: number;
	/**
	 * The board card's routing token (issue #686). Authored in `swarm.config.json`
	 * and **not editable here** — this screen only carries it through, so saving the
	 * tab cannot silently drop a token nothing on it renders.
	 */
	pmRoutingToken?: string;
	/** Merge automation for this repository (issue #1066). Unset means off. */
	autoMerge?: boolean;
	/** Review's zero-check policy for this repository (issue #1109). Unset means `required`. */
	reviewChecks?: ReviewChecksPolicy;
	/** Review's check wait for this repository, in minutes (issue #1109). Unset means 10. */
	reviewChecksWaitMinutes?: number;
	/** Tickets that may be in flight at once in this repository (issue #1185). Unset means 1. */
	wipLimit?: number;
	/**
	 * The command that releases what an agent run created outside its worktree (issue
	 * #1484). Authored in `swarm.config.json` and **not editable here** — carried
	 * through like {@link pmRoutingToken}, so saving the tab cannot drop it.
	 */
	worktreeCleanupCommand?: string;
}

/**
 * One row of the repository editor. Every text field is a string — the check wait's
 * number input included — the merge automation toggle a boolean and the check policy
 * its select's value, so the form state is exactly what its inputs render.
 *
 * `id` is form-only and never persisted: it is the row's React key, so a reorder moves
 * the row instead of rewriting two sets of inputs. A value-derived key — the trick
 * `targetKey` can afford, since the Agent Configuration rows are selects — would
 * change on every keystroke here and remount the input mid-edit.
 */
export interface RepositoryForm {
	id: string;
	repo: string;
	baseBranch: string;
	/**
	 * Carried opaquely, never edited here (issues #1241, #1250) — see
	 * {@link RepositoryEntry.branchPrefix}. Absent while the entry states none, so a save
	 * writes none back rather than turning the server's `issue-` default into an explicit
	 * `''`; read it through {@link legacyBranchPattern}, never directly.
	 */
	branchPrefix?: string;
	/**
	 * The repository's own branch name pattern (issue #1241). `''` states none, so the
	 * entry keeps running on `<branchPrefix>{issue_key}` and is saved without the key.
	 * Still stored per row, but edited for every row at once since issue #1246
	 * ({@link applyBranchPattern}).
	 */
	branchPattern: string;
	/**
	 * The repository's own commit subject pattern (issue #1242). `''` states none, so the
	 * entry keeps today's conventional subjects and card-titled pull requests. Edited for
	 * every row at once since issue #1246 ({@link applyCommitSubjectPattern}).
	 */
	commitSubjectPattern: string;
	/**
	 * The editor's length limit (issue #1242), as typed. `''` states none, so the default
	 * (72 characters) applies and the entry is saved without the key.
	 */
	commitSubjectMaxLength: string;
	/** Merge automation for this repository (issue #1066) — an unset entry reads as off. */
	autoMerge: boolean;
	/** Review's check policy (issue #1109) — an unset entry reads as `required`. */
	reviewChecks: ReviewChecksPolicy;
	/**
	 * Review's check wait in minutes (issue #1109), as typed. `''` states none, so the
	 * server's default (10 minutes) applies and the entry is saved without the key.
	 */
	reviewChecksWaitMinutes: string;
	/**
	 * The repository's WIP limit (issue #1185), as typed. `''` states none, so the
	 * server's default (1 ticket) applies and the entry is saved without the key.
	 */
	wipLimit: string;
	/**
	 * Carried opaquely, never rendered (issue #686). It rides on the row rather than
	 * being looked up at save time because a save sends the whole list positionally,
	 * and a row can be reordered or removed in between — so the token has to travel
	 * with the row it belongs to, not with its old index.
	 */
	pmRoutingToken?: string;
	/** Carried opaquely, never rendered (issue #1484) — for the reason {@link pmRoutingToken} is. */
	worktreeCleanupCommand?: string;
}

/**
 * The base branch a repository the dashboard creates or adds starts on — the same value
 * `PROJECT_DEFAULTS.baseBranch` (`src/config/schema.ts`) applies to an entry naming
 * none, restated here for the reason {@link NEW_REPOSITORY} states. Exported because
 * the New Project dialog now submits it explicitly (issue #883) instead of letting the
 * create schema fill it in unseen, so the dialog and this screen cannot drift.
 */
export const DEFAULT_BASE_BRANCH = 'main';

/**
 * The Review check policy an entry stating none runs under — the Review trigger's own
 * fallback (`src/triggers/handlers/review.ts`), restated for the reason
 * {@link NEW_REPOSITORY} states.
 */
export const DEFAULT_REVIEW_CHECKS_POLICY: ReviewChecksPolicy = 'required';

/**
 * What a row added here starts on — the same values `PROJECT_DEFAULTS`
 * (`src/config/schema.ts`) applies to an entry stating neither, so a repository added
 * on this screen and one added to `swarm.config.json` land identically. Spelled out
 * rather than imported, because that module's own imports reach the node-only agent-CLI
 * harness — the same reason `agent-targets.ts` restates `AGENT_CLIS`.
 */
const NEW_REPOSITORY = {
	repo: '',
	baseBranch: DEFAULT_BASE_BRANCH,
	branchPrefix: DEFAULT_BRANCH_PREFIX,
	branchPattern: '',
	commitSubjectPattern: '',
	commitSubjectMaxLength: '',
	autoMerge: false,
	reviewChecks: DEFAULT_REVIEW_CHECKS_POLICY,
	reviewChecksWaitMinutes: '',
	wipLimit: '',
} as const;

/** A row id no row in `rows` already uses, so keys stay unique across adds and removes. */
function nextRowId(rows: RepositoryForm[]): string {
	const highest = rows.reduce((max, row) => Math.max(max, Number.parseInt(row.id, 10) || 0), 0);
	return String(highest + 1);
}

/**
 * The stored list projected onto editable rows.
 *
 * An absent or empty list yields one blank row: the schema requires at least one entry,
 * so an editor showing none would offer nothing to fix.
 */
export function toRepositoryForms(repositories: RepositoryEntry[] | undefined): RepositoryForm[] {
	const rows = (repositories ?? []).map((entry, index) => ({
		id: String(index + 1),
		repo: entry.repo,
		baseBranch: entry.baseBranch ?? '',
		branchPattern: entry.branchPattern ?? '',
		commitSubjectPattern: entry.commitSubjectPattern ?? '',
		commitSubjectMaxLength: entry.commitSubjectMaxLength?.toString() ?? '',
		autoMerge: entry.autoMerge === true,
		reviewChecks: entry.reviewChecks ?? DEFAULT_REVIEW_CHECKS_POLICY,
		reviewChecksWaitMinutes: entry.reviewChecksWaitMinutes?.toString() ?? '',
		wipLimit: entry.wipLimit?.toString() ?? '',
		...(entry.branchPrefix !== undefined ? { branchPrefix: entry.branchPrefix } : {}),
		...(entry.pmRoutingToken ? { pmRoutingToken: entry.pmRoutingToken } : {}),
		...(entry.worktreeCleanupCommand
			? { worktreeCleanupCommand: entry.worktreeCleanupCommand }
			: {}),
	}));
	return rows.length > 0 ? rows : [{ id: '1', ...NEW_REPOSITORY }];
}

/**
 * The `repositories` list to send on save. The whole list goes every time, because
 * `projects.update` replaces it wholesale — so a field this screen does not edit still
 * has to be written back, or saving the tab would delete it. `pmRoutingToken` (issue
 * #686), `worktreeCleanupCommand` (issue #1484) and `branchPrefix` (issue #1250) are
 * such fields: authored in
 * `swarm.config.json`, with no input here, and carried straight through from the row
 * they were read onto. The prefix is written exactly as stored — an explicit `''`
 * included, an absent one left absent — since an absent prefix means `issue-`.
 *
 * A pre-#727 per-repository `scm` is deliberately *not* one of those: it is dropped
 * here exactly as the server drops it on parse, so the two surfaces agree that a
 * repository states no provider of its own.
 *
 * The check policy is always written, explicit like `autoMerge`; a blank check wait or
 * WIP limit is omitted, so the entry keeps running on the server's default rather than a
 * copy of it. The WIP limit has to be carried at all for the reason `pmRoutingToken`
 * does: a list saved without it would erase a limit set in `swarm.config.json`.
 */
export function toRepositoryEntries(rows: RepositoryForm[]): RepositoryEntry[] {
	return rows.map((row) => {
		const wait = row.reviewChecksWaitMinutes.trim();
		const wipLimit = row.wipLimit.trim();
		const maxLength = row.commitSubjectMaxLength.trim();
		return {
			repo: row.repo,
			baseBranch: row.baseBranch,
			...(row.branchPrefix !== undefined ? { branchPrefix: row.branchPrefix } : {}),
			...(row.branchPattern ? { branchPattern: row.branchPattern } : {}),
			...(row.commitSubjectPattern ? { commitSubjectPattern: row.commitSubjectPattern } : {}),
			...(maxLength ? { commitSubjectMaxLength: Number(maxLength) } : {}),
			autoMerge: row.autoMerge,
			reviewChecks: row.reviewChecks,
			...(wait ? { reviewChecksWaitMinutes: Number(wait) } : {}),
			...(wipLimit ? { wipLimit: Number(wipLimit) } : {}),
			...(row.pmRoutingToken ? { pmRoutingToken: row.pmRoutingToken } : {}),
			...(row.worktreeCleanupCommand ? { worktreeCleanupCommand: row.worktreeCleanupCommand } : {}),
		};
	});
}

/**
 * The pattern a row's legacy prefix stands for, `<prefix>{issue_key}` (issue #1250). An
 * entry stating no prefix runs on `issue-`, exactly as the server resolves it
 * (`legacyPrefix`, `src/pipeline/task-branch.ts`) — so it reads `issue-{issue_key}`,
 * while an explicit `''` reads `{issue_key}`.
 */
export function legacyBranchPattern(row: Pick<RepositoryForm, 'branchPrefix'>): string {
	return branchPatternFromPrefix(row.branchPrefix ?? DEFAULT_BRANCH_PREFIX);
}

/**
 * The pattern a row names its task branches by (issue #1241) — its own, or its
 * {@link legacyBranchPattern}, the same resolution the server applies
 * (`resolveBranchPattern`, `src/pipeline/task-branch.ts`).
 */
export function effectiveBranchPattern(
	row: Pick<RepositoryForm, 'branchPattern' | 'branchPrefix'>,
): string {
	return row.branchPattern || legacyBranchPattern(row);
}

/**
 * The row patch an edited pattern applies. A pattern equal to what the legacy prefix
 * already renders is stored as none, so an entry opened and applied unchanged is not
 * made dirty — and keeps following its prefix.
 */
export function branchPatternPatch(
	row: Pick<RepositoryForm, 'branchPrefix'>,
	pattern: string,
): Pick<RepositoryForm, 'branchPattern'> {
	return { branchPattern: pattern === legacyBranchPattern(row) ? '' : pattern };
}

/**
 * The pattern a row words its commit subjects by (issue #1242) — its own, or the
 * default `{work_type}: {subject}`, the same resolution the server applies
 * (`resolveCommitSubjectPattern`, `src/pipeline/commit-subject-pattern.ts`).
 */
export function effectiveCommitSubjectPattern(
	row: Pick<RepositoryForm, 'commitSubjectPattern'>,
): string {
	return row.commitSubjectPattern || DEFAULT_COMMIT_SUBJECT_PATTERN;
}

/** The length limit a row's pattern editor warns above (issue #1242) — its own, or 72. */
export function effectiveCommitSubjectMaxLength(
	row: Pick<RepositoryForm, 'commitSubjectMaxLength'>,
): number {
	const stated = Number.parseInt(row.commitSubjectMaxLength.trim(), 10);
	return Number.isFinite(stated) ? stated : DEFAULT_COMMIT_SUBJECT_MAX_LENGTH;
}

/**
 * The branch name pattern every row names its task branches by (issue #1246), or
 * `undefined` when the rows differ. The patterns are set once per project but still
 * stored per repository, so a project written before that can hold several; the screen
 * says so rather than showing one of them as the project's.
 *
 * Compared by {@link effectiveBranchPattern}: a row on its legacy prefix and a row
 * stating the same pattern outright name their branches identically.
 */
export function sharedBranchPattern(
	rows: Array<Pick<RepositoryForm, 'branchPattern' | 'branchPrefix'>>,
): string | undefined {
	const patterns = new Set(rows.map(effectiveBranchPattern));
	return patterns.size === 1 ? [...patterns][0] : undefined;
}

/**
 * Apply one branch name pattern to every row (issue #1246). Each row stores it through
 * {@link branchPatternPatch}, so a row whose prefix already renders it keeps following
 * the prefix — the same name either way.
 */
export function applyBranchPattern(rows: RepositoryForm[], pattern: string): RepositoryForm[] {
	return rows.map((row) => ({ ...row, ...branchPatternPatch(row, pattern) }));
}

type CommitSubjectNamingForm = Pick<
	RepositoryForm,
	'commitSubjectPattern' | 'commitSubjectMaxLength'
>;

/**
 * The commit subject pattern and length limit every row shares (issue #1246), as the
 * first row states them, or `undefined` when the rows differ.
 *
 * The pattern is compared as stated, not as {@link effectiveCommitSubjectPattern}: a
 * repository stating none titles its pull requests by their card, one stating the
 * default by the rendered subject, so the two do not behave alike. The limit only
 * defaults, so it is compared by its effective value.
 */
export function sharedCommitSubjectNaming(
	rows: CommitSubjectNamingForm[],
): CommitSubjectNamingForm | undefined {
	const [first] = rows;
	if (!first) return undefined;
	const limit = effectiveCommitSubjectMaxLength(first);
	const shared = rows.every(
		(row) =>
			row.commitSubjectPattern === first.commitSubjectPattern &&
			effectiveCommitSubjectMaxLength(row) === limit,
	);
	return shared
		? {
				commitSubjectPattern: first.commitSubjectPattern,
				commitSubjectMaxLength: first.commitSubjectMaxLength,
			}
		: undefined;
}

/**
 * Apply one commit subject pattern and length limit to every row (issue #1246), so
 * every repository ends up stating the same values. When no row states a pattern and
 * the default is applied unchanged, none is kept, so the editor opened and applied
 * as-is makes nothing dirty — and pull requests keep their card's title, which only a
 * stated pattern replaces. Otherwise every row states what was applied, the default
 * included. The limit follows the same rule.
 */
export function applyCommitSubjectPattern(
	rows: RepositoryForm[],
	pattern: string,
	maxLength: number,
): RepositoryForm[] {
	const keepsNoPattern =
		rows.every((row) => !row.commitSubjectPattern) && pattern === DEFAULT_COMMIT_SUBJECT_PATTERN;
	const keepsNoLimit =
		rows.every((row) => !row.commitSubjectMaxLength.trim()) &&
		maxLength === DEFAULT_COMMIT_SUBJECT_MAX_LENGTH;
	return rows.map((row) => ({
		...row,
		commitSubjectPattern: keepsNoPattern ? '' : pattern,
		commitSubjectMaxLength: keepsNoLimit ? '' : String(maxLength),
	}));
}

/**
 * Append a blank row at the end — the lowest-priority position, never the default.
 *
 * It starts on the project's patterns (issue #1246) when the rows share them, so a
 * repository added later names its branches and commits like the rest. While they
 * differ there is no project pattern to take, so it starts on the defaults and the
 * screen lists it among the differing rows.
 */
export function addRepository(rows: RepositoryForm[]): RepositoryForm[] {
	const added: RepositoryForm = { id: nextRowId(rows), ...NEW_REPOSITORY };
	const branchPattern = sharedBranchPattern(rows);
	const commitSubject = sharedCommitSubjectNaming(rows);
	return [
		...rows,
		{
			...added,
			...(branchPattern !== undefined ? branchPatternPatch(added, branchPattern) : {}),
			...commitSubject,
		},
	];
}

/**
 * Drop one row, unless it is the last one: a project owns at least one repository
 * (`repositories: z.array(…).min(1)`), so an empty list would be refused server-side
 * with nothing left on screen to fix. The Remove button is disabled for it too — this
 * is the rule, that is the affordance.
 */
export function removeRepository(rows: RepositoryForm[], index: number): RepositoryForm[] {
	if (rows.length <= 1) return rows;
	return rows.filter((_, i) => i !== index);
}

/**
 * Move one row one position up or down. Order is meaningful: the first entry is the
 * project's default repository, so moving a row to the top is how that is changed.
 */
export function moveRepository(
	rows: RepositoryForm[],
	index: number,
	direction: 'up' | 'down',
): RepositoryForm[] {
	const swapWith = direction === 'up' ? index - 1 : index + 1;
	if (index < 0 || index >= rows.length || swapWith < 0 || swapWith >= rows.length) {
		return rows;
	}
	const next = [...rows];
	[next[index], next[swapWith]] = [next[swapWith] as RepositoryForm, next[index] as RepositoryForm];
	return next;
}

/** Apply one field's change to a row. Out-of-range indexes are a no-op. */
export function patchRepository(
	rows: RepositoryForm[],
	index: number,
	patch: Partial<Omit<RepositoryForm, 'id'>>,
): RepositoryForm[] {
	if (!rows[index]) return rows;
	return rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
}

/**
 * Repositories named by more than one row. The server's conflict guard only refuses a
 * repository *another* project owns, so a list repeating one would be accepted and leave
 * the project ambiguous about which entry a delivery belongs to — this is the check that
 * has no server-side twin, which is why Save is blocked on it client-side.
 *
 * Compared trimmed, so surrounding whitespace can't disguise the same repository twice.
 */
export function duplicateRepositories(rows: RepositoryForm[]): string[] {
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const row of rows) {
		const repo = row.repo.trim();
		if (!repo) continue;
		if (seen.has(repo)) duplicates.add(repo);
		seen.add(repo);
	}
	return [...duplicates];
}

/**
 * Whether the edited list differs from the stored one — position included, since the
 * first entry is the project's default repository. The stored side is projected through
 * {@link toRepositoryForms} so both sides compare in the same shape.
 */
export function areRepositoriesDirty(
	rows: RepositoryForm[],
	stored: RepositoryEntry[] | undefined,
): boolean {
	const storedRows = toRepositoryForms(stored);
	if (rows.length !== storedRows.length) return true;
	return rows.some((row, i) => {
		const other = storedRows[i];
		return (
			row.repo !== other?.repo ||
			row.baseBranch !== other?.baseBranch ||
			row.branchPrefix !== other?.branchPrefix ||
			row.branchPattern !== other?.branchPattern ||
			row.commitSubjectPattern !== other?.commitSubjectPattern ||
			row.commitSubjectMaxLength.trim() !== other?.commitSubjectMaxLength ||
			row.autoMerge !== other?.autoMerge ||
			row.reviewChecks !== other?.reviewChecks ||
			row.reviewChecksWaitMinutes.trim() !== other?.reviewChecksWaitMinutes ||
			row.wipLimit.trim() !== other?.wipLimit
		);
	});
}

/**
 * The repository to display for a project, or `''` when it declares none (which the
 * schema forbids, so it only happens for a partially-loaded cache entry). Callers that
 * render a link should test the result before building a URL.
 */
export function projectRepo(project: ProjectWithRepositories | null | undefined): string {
	return project?.repositories?.[0]?.repo ?? '';
}

/** The Repo input attributes for a project on one SCM provider. */
export interface RepoInputShape {
	/** The input's `pattern`: exactly the provider's segment count, none empty. */
	pattern: string;
	/** The provider's own names for those segments (`owner/repo`, …). */
	placeholder: string;
}

/**
 * How a repository input should read for a project on `scm` — two segments on most
 * providers, three on Azure DevOps (`organization/project/repository`, issue #1089
 * phase 6/6). Read off `SCM_REPO_COORDINATES` (`src/scm/repo-coordinates.ts`, runtime-free),
 * the catalogue the server validates the same field against, so the browser never
 * refuses a repository the server would accept. A project naming no provider — or one
 * this bundle does not know — gets the two-segment shape the server expects of it.
 */
export function repoInputShape(scm: string | null | undefined): RepoInputShape {
	const known = scm && Object.hasOwn(SCM_REPO_COORDINATES, scm);
	const coordinates = SCM_REPO_COORDINATES[known ? (scm as ScmType) : 'github'];
	return {
		pattern: Array.from({ length: coordinates.segments }, () => '[^/]+').join('/'),
		placeholder: coordinates.format,
	};
}
