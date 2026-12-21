/**
 * Per-model capability metadata — the single source of truth for what
 * `AgentConfig.model` / `AgentConfig.reasoning` (`src/config/schema.ts`) accept,
 * and what the dashboard's per-phase Agent Configuration offers as choices
 * (the phase-6 dashboard backlog).
 *
 * Each logical model is described by a {@link ModelCapability}: a stable
 * configured id (what config stores), a user-facing label, the normalized
 * reasoning levels it supports, and — for `antigravity` — the exact `agy models`
 * variant string each reasoning level maps to. Reasoning is normalized to one
 * enum ({@link REASONING_LEVELS}, surfaced as "Reasoning" in the UI) but its
 * launch mapping stays per-CLI (`resolveModelLaunch`) — we never pretend the
 * CLIs share argument semantics or that a level means the same compute across
 * providers (issue #180).
 *
 * The three CLIs expose reasoning differently:
 *  - `claude`: a separate `--effort <low|medium|high|xhigh|max>` flag; the model
 *    is a short alias (`sonnet`, `opus`, …) that always resolves to the current
 *    model in that tier.
 *  - `codex`: a separate `model_reasoning_effort` config value passed as
 *    `-c model_reasoning_effort="<level>"`; models are short identifiers. Its
 *    range runs one level *above* claude's — `ultra`, which the GPT-6 and
 *    GPT-5.6 Sol/Terra entries accept and nothing on claude does (issue #893).
 *  - `antigravity` (agy 1.1.5+): the reasoning effort is part of the model
 *    *slug* `agy models` prints (`gemini-4-hydrogen-high`) — the string `--model`
 *    pins reliably — so a logical model + reasoning maps back to that exact slug.
 *    agy also grew a separate `--effort` flag (1.6.1 declares
 *    `none|low|medium|high|xhigh|max`), but SWARM keeps driving it through the
 *    combined slug, which 1.6.1 still accepts. agy once also served single-variant
 *    models (`claude-sonnet-4-6`, `gpt-oss-120b-medium`) with a fixed slug and no
 *    reasoning choice; 1.6.1 serves none, so they survive only as retirements.
 *    Pre-1.1.5 agy printed parenthesized display strings
 *    (`"Gemini 3.6 Flash (High)"`) instead; those linger only as legacy config
 *    values (`LEGACY_ANTIGRAVITY_DISPLAY_STRINGS`), never a launch target.
 *
 * These are capability *inputs* observed on the current dev host, not a promise
 * that provider catalogs never change — hence the legacy back-compat sets
 * (§below) and `resolveModelLaunch`'s fail-visibly behavior. A provider that
 * *withdraws* a model is the same drift arriving from the other side, and it is
 * not cosmetic: `agy` rejects an unknown `--model` outright and the Codex API
 * answers a retired id with a `400 … not supported`, so a config still naming a
 * retired model fails every launch before a turn runs. Retirements are therefore
 * recorded as data too ({@link RETIRED_ANTIGRAVITY_MODELS},
 * {@link RETIRED_CODEX_MODELS}), which is what keeps those configs loading and
 * re-points them at a model that exists.
 */

import { z } from 'zod';
import type { AgentCli } from './agent-cli.js';

/**
 * Normalized reasoning levels shown in the UI, ordered lightest → heaviest.
 *
 * A genuine **union** across the CLIs, not any one CLI's own enum: it was
 * claude's `--effort` list verbatim until `codex` turned out to accept a sixth
 * level above `max` — `ultra`, on GPT-6 and GPT-5.6 Sol/Terra, which `codex`
 * honours as `-c model_reasoning_effort="ultra"` (issue #893). So the enum is now
 * wider than every individual CLI, and *which* levels are real is decided
 * per-model by {@link ModelCapability.reasoningChoices} rather than per-CLI —
 * `ultra` is offered on those Codex models alone and rejected everywhere else
 * (claude's `--effort` has no such level; nor do GPT-5.6 Luna and GPT-5.5).
 *
 * That per-model narrowing is the whole normalization contract from issue #180,
 * unchanged: one enum at the config/UI boundary, per-CLI launch mapping in
 * `resolveModelLaunch`, and no claim that a level costs the same compute across
 * CLIs. What adding `ultra` costs is only the shorthand of reading the widest
 * range off the enum — a level's existence here was never a per-CLI promise, and
 * is now visibly not one.
 */
export const REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** Zod enum for a normalized reasoning level — the boundary validator (issue #180). */
export const ReasoningLevelSchema = z.enum(REASONING_LEVELS);

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
	return typeof value === 'string' && (REASONING_LEVELS as readonly string[]).includes(value);
}

/**
 * One logical model a phase/run can be configured to use.
 *
 * `id` is the stable value stored in config (`AgentConfig.model`) — a claude
 * alias, a codex short id, or a *logical* antigravity name (`gemini-4-hydrogen`,
 * not the combined `gemini-4-hydrogen-high` slug). `label` is what
 * the dashboard's Model selector shows.
 *
 * `reasoningChoices` are the normalized levels the user may pick; an empty list
 * means the model exposes no reasoning choice (an antigravity single-variant
 * model — none is live today — or any model whose CLI we don't drive with a level). `defaultReasoning`
 * is the level used when none is chosen and it is discoverable — `null` when the
 * CLI controls the default itself (claude) or none is reliably known.
 *
 * `variantByReasoning` / `fixedVariant` are antigravity-only: they carry the
 * exact `agy models` string each reasoning level maps to (`variantByReasoning`)
 * or the single fixed variant (`fixedVariant`). Absent for claude/codex, whose
 * `id` is passed to `--model` directly.
 */
export interface ModelCapability {
	cli: AgentCli;
	id: string;
	label: string;
	reasoningChoices: readonly ReasoningLevel[];
	defaultReasoning: ReasoningLevel | null;
	/** antigravity: normalized level → exact `agy models` variant string. */
	variantByReasoning?: Partial<Record<ReasoningLevel, string>>;
	/** antigravity single-variant models: the one exact `agy models` string. */
	fixedVariant?: string;
}

/**
 * Claude's `--effort` enum — spelled out rather than aliased to
 * {@link REASONING_LEVELS}, which stopped being claude's list when `ultra`
 * joined it for Codex (issue #893). `--effort ultra` is not a flag value claude
 * accepts, so no claude model may offer it.
 */
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * Per-model reasoning support is a **hand-maintained catalog**, not something the
 * CLIs expose a clean machine-readable list for. Update the `choices`/`default`
 * below when a provider's model lineup or its reasoning knobs change. A model
 * with an empty `choices` list exposes **no reasoning control** — the config
 * schema rejects a reasoning level for it and the dashboard shows the selector
 * disabled ("Fixed"), the same as an antigravity single-variant model.
 *
 * Sources: Claude effort matrix (verified 2026-07 —
 * platform.claude.com/docs/build-with-claude/effort — effort supported by
 * Fable 5 / Opus 4.8 / Sonnet 5, default `high`; **Haiku 4.5 does NOT support
 * the effort parameter** — it only does budget-based thinking, which SWARM's
 * `--effort` harness can't drive, so it is non-reasoning here). The Codex
 * entries were re-verified against `codex-cli` 0.153.4 on 2026-09-09 (issue
 * #893) — each id probed with `codex exec --model <id> --sandbox read-only`, and
 * every level/default read off the catalog the binary embeds
 * (`supported_reasoning_levels` / `default_reasoning_level`). Note that being in
 * that bundled catalog is *not* on its own proof a model is usable: it lists ids
 * a given account cannot call (`gpt-5.2` 400s on a ChatGPT-account login), so
 * only ids that answered a live probe are here.
 */

/** `claude --model <alias> --effort <level>`. Effort defaults to `high` where supported. */
const CLAUDE_CAPABILITIES: readonly ModelCapability[] = [
	{ id: 'fable', label: 'Fable', choices: CLAUDE_EFFORTS, default: 'high' as const },
	{ id: 'opus', label: 'Opus', choices: CLAUDE_EFFORTS, default: 'high' as const },
	{ id: 'sonnet', label: 'Sonnet', choices: CLAUDE_EFFORTS, default: 'high' as const },
	// Haiku 4.5 has no `--effort` control (budget-based thinking only) → no reasoning.
	{ id: 'haiku', label: 'Haiku', choices: [], default: null },
].map(({ id, label, choices, default: def }) => ({
	cli: 'claude' as const,
	id,
	label,
	reasoningChoices: choices as readonly ReasoningLevel[],
	defaultReasoning: def,
}));

/**
 * `codex --model <id> -c model_reasoning_effort="<level>"`.
 *
 * Both the range *and* the default are per model — there is no blanket Codex
 * default. GPT-6 Astra and GPT-5.6 Sol default to `low`, and hardcoding `medium`
 * for them (as SWARM did until issue #893) silently ran them heavier than the CLI
 * would have. `ultra` is real on GPT-6 Astra and GPT-5.6 Sol/Terra and on nothing
 * else here; GPT-5.6 Luna stops at `max` and GPT-5.5 at `xhigh`.
 *
 * Listed newest first, which is also the order the dashboard's Model selector
 * offers. GPT-5.4 and GPT-5.4 Mini were retired on 2026-08-31 and now 400 —
 * they live on only in {@link RETIRED_CODEX_MODELS}.
 */
/** The two Codex ranges narrower than the full enum, named so the table reads as one. */
const CODEX_TO_MAX = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const CODEX_TO_XHIGH = ['low', 'medium', 'high', 'xhigh'] as const;
const CODEX_CAPABILITIES: readonly ModelCapability[] = [
	{ id: 'gpt-6-astra', label: 'GPT-6-Astra', choices: REASONING_LEVELS, default: 'low' },
	{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', choices: REASONING_LEVELS, default: 'low' },
	{ id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', choices: REASONING_LEVELS, default: 'medium' },
	{ id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', choices: CODEX_TO_MAX, default: 'medium' },
	{ id: 'gpt-5.5', label: 'GPT-5.5', choices: CODEX_TO_XHIGH, default: 'medium' },
].map(({ id, label, choices, default: def }) => ({
	cli: 'codex' as const,
	id,
	label,
	reasoningChoices: choices as readonly ReasoningLevel[],
	defaultReasoning: def as ReasoningLevel,
}));

/**
 * The reasoning tiers every model agy 1.6.1 serves exposes: low through xhigh,
 * each folding back into the `<id>-<level>` slug `agy models` prints
 * (`gemini-4-hydrogen-high`).
 */
const ANTIGRAVITY_TIERS = ['low', 'medium', 'high', 'xhigh'] as const;

/**
 * One tiered Gemini model, in the `gemini-<name>-<level>` slug shape agy 1.6.1
 * prints. Spelled once rather than per model so the next release can't
 * accidentally state a different tier set or slug shape for one of them.
 */
function geminiTieredModel(id: string, label: string): ModelCapability {
	return {
		cli: 'antigravity',
		id,
		label,
		reasoningChoices: ANTIGRAVITY_TIERS,
		defaultReasoning: 'medium',
		variantByReasoning: Object.fromEntries(
			ANTIGRAVITY_TIERS.map((level) => [level, `${id}-${level}`]),
		),
	};
}

/**
 * `agy --model <slug>`. The logical model + reasoning re-combine into the exact
 * `agy models` slug (`gemini-4-hydrogen-high`).
 *
 * Verified against agy 1.6.1 on 2026-12-21 (issue #1486), which serves exactly
 * two model families — Gemini 4 Hydrogen and Gemini Helium, each with
 * low/medium/high/xhigh — and rejects every slug the earlier catalog launched
 * (Gemini 3.6–3.8 Flash, 3.1 Pro, Claude Sonnet/Opus 4.6, GPT-OSS 120B). Those
 * live on only in {@link RETIRED_ANTIGRAVITY_MODELS}. Hydrogen is listed first
 * because it is the coded default, which keeps the default at the top of the
 * dashboard's Model selector; `agy models` itself prints Helium first.
 */
const ANTIGRAVITY_CAPABILITIES: readonly ModelCapability[] = [
	geminiTieredModel('gemini-4-hydrogen', 'Gemini 4 Hydrogen'),
	geminiTieredModel('gemini-helium', 'Gemini Helium'),
];

/** Every logical model, keyed by CLI. The catalog the whole app reads. */
export const MODEL_CAPABILITIES: Readonly<Record<AgentCli, readonly ModelCapability[]>> = {
	claude: CLAUDE_CAPABILITIES,
	antigravity: ANTIGRAVITY_CAPABILITIES,
	codex: CODEX_CAPABILITIES,
};

/** `claude --model <alias>` — always resolves to the current model in that tier. */
export const CLAUDE_MODELS = CLAUDE_CAPABILITIES.map((m) => m.id);
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

/** `agy --model "<name>"` — the *logical* model ids (reasoning is chosen separately). */
export const ANTIGRAVITY_MODELS = ANTIGRAVITY_CAPABILITIES.map((m) => m.id);
export type AntigravityModel = (typeof ANTIGRAVITY_MODELS)[number];

/** `codex --model <name>` — short identifiers from the Codex models list. */
export const CODEX_MODELS = CODEX_CAPABILITIES.map((m) => m.id);
export type CodexModel = (typeof CODEX_MODELS)[number];

/** Per-CLI known logical-model ids, keyed the same way `DEFAULT_COMMAND` is. */
export const AGENT_MODELS: Readonly<Record<AgentCli, readonly string[]>> = {
	claude: CLAUDE_MODELS,
	antigravity: ANTIGRAVITY_MODELS,
	codex: CODEX_MODELS,
};

/** Every known logical model across all CLIs — used when a config doesn't pin `cli`. */
export const ALL_AGENT_MODELS: readonly string[] = [
	...CLAUDE_MODELS,
	...ANTIGRAVITY_MODELS,
	...CODEX_MODELS,
];

/**
 * Coded default logical model per agent CLI when no configuration overrides it.
 *
 * Antigravity's is the same model every retired selection migrates onto
 * ({@link RETIRED_ANTIGRAVITY_MODELS}). The default is what every unconfigured
 * phase inherits, so it normally moves on evidence from real runs rather than on
 * a model's arrival in `agy models` (issue #892) — but agy 1.6.1 withdrew the
 * whole earlier catalog at once, the previous default `gemini-3.6-flash`
 * included, so Gemini 4 Hydrogen became the default by operator decision on
 * 2026-12-21 (issue #1486). Gemini Helium is selectable per phase.
 */
export const DEFAULT_MODEL_PER_CLI: Record<AgentCli, string> = {
	claude: 'sonnet',
	antigravity: 'gemini-4-hydrogen',
	codex: 'gpt-5.6-terra',
};

/**
 * Every combined `agy models` slug SWARM can launch (`gemini-4-hydrogen-high`,
 * `gemini-helium-low`, …) — the exact strings agy 1.6.1 accepts on `--model`.
 * Derived from the capabilities so it can't drift from what `resolveModelLaunch`
 * emits; `splitAntigravityModel` decomposes any of them back into logical model
 * + reasoning. A retired model's slugs are therefore absent by construction —
 * they are recognized on the way *in* ({@link RETIRED_ANTIGRAVITY_MODELS}) but
 * are never a launch target.
 */
export const ANTIGRAVITY_MODEL_SLUGS: readonly string[] = ANTIGRAVITY_CAPABILITIES.flatMap((m) =>
	m.fixedVariant ? [m.fixedVariant] : Object.values(m.variantByReasoning ?? {}),
);

/**
 * Retired pre-1.1.5 agy display strings (`"Gemini 3.5 Flash (High)"`) that
 * pre-#180 SWARM configs stored in `AgentConfig.model` before reasoning became a
 * separate field. agy's model list no longer contains them, so they are never a
 * launch target — but the config schema still accepts them and
 * `splitAntigravityModel` migrates them losslessly to logical model + reasoning
 * (which then launches today's slug), so those configs keep working (issue #180,
 * #409). A string naming a model the provider has since retired keeps its entry
 * here and picks up the replacement on the second hop — the two sets compose
 * rather than each restating the other's mapping. Since agy 1.6.1 every model
 * these strings name is retired (issue #1486), so each of them lands on
 * {@link RETIRED_ANTIGRAVITY_MODELS}' replacement, with the substitution naming
 * the retired model the string decomposed to.
 */
export const LEGACY_ANTIGRAVITY_DISPLAY_STRINGS: Readonly<
	Record<string, { model: string; reasoning?: ReasoningLevel }>
> = {
	'Gemini 3.5 Flash (Low)': { model: 'gemini-3.5-flash', reasoning: 'low' },
	'Gemini 3.5 Flash (Medium)': { model: 'gemini-3.5-flash', reasoning: 'medium' },
	'Gemini 3.5 Flash (High)': { model: 'gemini-3.5-flash', reasoning: 'high' },
	'Gemini 3.6 Flash (Low)': { model: 'gemini-3.6-flash', reasoning: 'low' },
	'Gemini 3.6 Flash (Medium)': { model: 'gemini-3.6-flash', reasoning: 'medium' },
	'Gemini 3.6 Flash (High)': { model: 'gemini-3.6-flash', reasoning: 'high' },
	'Gemini 3.1 Pro (Low)': { model: 'gemini-3.1-pro', reasoning: 'low' },
	'Gemini 3.1 Pro (High)': { model: 'gemini-3.1-pro', reasoning: 'high' },
	'Claude Sonnet 4.6 (Thinking)': { model: 'claude-sonnet-4.6' },
	'Claude Opus 4.6 (Thinking)': { model: 'claude-opus-4.6' },
	'GPT-OSS 120B (Medium)': { model: 'gpt-oss-120b' },
};

/**
 * A stored model value resolved to a *live* logical selection — an antigravity
 * combined string decomposed, or a retired model (either CLI's) re-pointed.
 * `retiredFrom` names the retired model the value came from, when it named one —
 * present so a caller can report the substitution instead of silently running a
 * different model.
 */
export interface ModelSelection {
	model: string;
	reasoning?: ReasoningLevel;
	retiredFrom?: string;
}

/**
 * One antigravity model the *provider* has withdrawn, plus the live model a
 * stored selection naming it migrates onto.
 *
 * `id` is the logical id configs stored, `variantByReasoning`/`fixedVariant` the
 * combined slugs it used to launch — kept so a config that stored the combined
 * string rather than the logical id migrates the same way.
 */
export interface RetiredAntigravityModel {
	id: string;
	/** The live logical model this selection resolves to instead. */
	replacedBy: string;
	/** The retired model's own `agy` slugs, by the reasoning level each carried. */
	variantByReasoning?: Partial<Record<ReasoningLevel, string>>;
	/** A retired single-variant model's one slug. */
	fixedVariant?: string;
}

/** A retired tiered Gemini model whose slugs were `<id>-<level>`, re-pointed at today's default. */
function retiredGeminiTier(id: string, levels: readonly ReasoningLevel[]): RetiredAntigravityModel {
	return {
		id,
		replacedBy: 'gemini-4-hydrogen',
		variantByReasoning: Object.fromEntries(levels.map((level) => [level, `${id}-${level}`])),
	};
}

/**
 * Antigravity models `agy models` no longer lists — the *third* back-compat set,
 * and the one with teeth. The two above are strings agy stopped *printing* while
 * still accepting the model behind them; these name models agy stopped serving,
 * and print mode rejects an unknown `--model` outright (`invalid model
 * selection`, `status: ERROR`, zero turns), so a config still naming one fails
 * every launch before a turn runs (issue #892 — SWARM's own coded default was
 * `gemini-3.5-flash` when agy 1.1.28 withdrew it).
 *
 * Deleting the entry instead was not an option: `isKnownModel`
 * (`src/config/schema.ts`) rejects a model outside the catalog, so a project,
 * phase, or global default still storing the retired id would stop the whole
 * stored config from parsing. Recording the retirement keeps those configs
 * loading *and* lands them on a model that exists — `splitAntigravityModel`
 * migrates the value everywhere it is read (config parse, the dashboard's
 * selectors, `resolveModelLaunch`), and the launch reports the substitution
 * rather than quietly running a different model ({@link ModelLaunch.retiredModel}).
 *
 * Pick `replacedBy` as the nearest surviving model, so the reasoning level a
 * config already stores survives the hop: every tiered entry here offered a
 * subset of low/medium/high, all of which Gemini 4 Hydrogen keeps, and a retired
 * fixed-variant model (no reasoning) lands on the replacement's default tier.
 * Point a retirement at a *live* model, never at another retired one — the
 * migration is a single hop, and the substitution warning must name the model
 * the config actually stored. `tests/unit/harness/models.test.ts` holds both
 * requirements as catalog invariants, so a future retirement can't be pointed at
 * a dead hop or at a model with narrower tiers and reintroduce a failing launch.
 */
export const RETIRED_ANTIGRAVITY_MODELS: readonly RetiredAntigravityModel[] = [
	// Withdrawn by agy 1.1.28 (issue #892). Its replacement, 3.6 Flash, was itself
	// withdrawn by 1.6.1, so this entry points straight at today's replacement
	// rather than chaining through a dead hop.
	retiredGeminiTier('gemini-3.5-flash', ['low', 'medium', 'high']),
	// Withdrawn by agy 1.6.1 (issue #1486): the whole earlier catalog.
	retiredGeminiTier('gemini-3.8-flash', ['low', 'medium', 'high']),
	retiredGeminiTier('gemini-3.7-flash', ['low', 'medium', 'high']),
	retiredGeminiTier('gemini-3.6-flash', ['low', 'medium', 'high']),
	retiredGeminiTier('gemini-3.1-pro', ['low', 'high']),
	{ id: 'claude-sonnet-4.6', replacedBy: 'gemini-4-hydrogen', fixedVariant: 'claude-sonnet-4-6' },
	{
		id: 'claude-opus-4.6',
		replacedBy: 'gemini-4-hydrogen',
		fixedVariant: 'claude-opus-4-6-thinking',
	},
	{ id: 'gpt-oss-120b', replacedBy: 'gemini-4-hydrogen', fixedVariant: 'gpt-oss-120b-medium' },
];

/**
 * The live selection a retired antigravity value migrates to — matching either a
 * retired logical id (`gemini-3.5-flash`) or one of that model's retired slugs
 * (`gemini-3.5-flash-high`, whose reasoning level carries over). `null` when the
 * value names nothing retired, which is every current model and every unknown
 * string.
 */
export function migrateRetiredAntigravityModel(model: string): ModelSelection | null {
	for (const retired of RETIRED_ANTIGRAVITY_MODELS) {
		if (retired.id === model || retired.fixedVariant === model) {
			return { model: retired.replacedBy, retiredFrom: retired.id };
		}
		for (const [level, variant] of Object.entries(retired.variantByReasoning ?? {})) {
			if (variant !== model) continue;
			return {
				model: retired.replacedBy,
				reasoning: level as ReasoningLevel,
				retiredFrom: retired.id,
			};
		}
	}
	return null;
}

/**
 * One codex model OpenAI has retired, plus the live model a stored selection
 * naming it migrates onto.
 *
 * Deliberately thinner than {@link RetiredAntigravityModel}: codex has no
 * combined slug and no legacy display string, so `id` is both what config stored
 * and what used to reach `--model`, and a retirement is a single id → id hop.
 * `reasoningChoices` records the range the retired model *offered*, which is the
 * range a stored config may still carry into the hop — recorded so the
 * "replacement keeps every level" invariant is checkable rather than assumed
 * (the antigravity set gets that from its per-level slugs).
 */
export interface RetiredCodexModel {
	id: string;
	/** The live logical model this selection resolves to instead. */
	replacedBy: string;
	/** The reasoning levels the retired model itself accepted. */
	reasoningChoices: readonly ReasoningLevel[];
}

/**
 * Codex models the *provider* has retired — the codex twin of
 * {@link RETIRED_ANTIGRAVITY_MODELS}, and the same failure mode arriving from a
 * second provider (issue #893). Both entries were withdrawn on 2026-08-31 and
 * the API now answers them outright: `400 … The 'gpt-5.4' model is not supported
 * when using Codex with a ChatGPT account`. Anyone whose config still selects one
 * gets a phase that dies before a turn runs.
 *
 * Deleting the entries instead was not an option, for exactly the reason #892
 * recorded: `isKnownModel` (`src/config/schema.ts`) rejects a model outside the
 * catalog, so a project, phase, or global default still storing one would stop
 * the whole stored config from parsing — taking the dashboard's Agent
 * Configuration down with it. Recording the retirement keeps those configs
 * loading *and* lands them on a model that works, with the substitution reported
 * rather than silent ({@link ModelLaunch.retiredModel}).
 *
 * `replacedBy` is the nearest surviving model, so the reasoning level a config
 * already stores survives the hop: GPT-5.5 covers `gpt-5.4`'s low…xhigh range
 * and, being a superset, `gpt-5.4-mini`'s low…high as well. Not a GPT-5.6 or
 * GPT-6 entry — those are a tier up in cost and behavior, and a retirement
 * should not quietly promote a phase to a heavier model.
 * `tests/unit/harness/models.test.ts` holds the range requirement as a catalog
 * invariant so a future retirement can't be pointed at a narrower model and
 * reintroduce a rejected effort.
 */
export const RETIRED_CODEX_MODELS: readonly RetiredCodexModel[] = [
	{ id: 'gpt-5.4', replacedBy: 'gpt-5.5', reasoningChoices: ['low', 'medium', 'high', 'xhigh'] },
	{ id: 'gpt-5.4-mini', replacedBy: 'gpt-5.5', reasoningChoices: ['low', 'medium', 'high'] },
];

/**
 * The live selection a retired codex model id migrates to, or `null` when the
 * value names nothing retired — which is every current model and every unknown
 * string. The stored reasoning level is not touched: it rides along on the target
 * unchanged, and the replacement is chosen to still accept it.
 */
export function migrateRetiredCodexModel(model: string): ModelSelection | null {
	const retired = RETIRED_CODEX_MODELS.find((entry) => entry.id === model);
	return retired ? { model: retired.replacedBy, retiredFrom: retired.id } : null;
}

/**
 * Whether a stored model value can *only* be an antigravity selection — a live
 * logical id (`gemini-4-hydrogen`), one of today's combined slugs
 * (`gemini-4-hydrogen-high`), a pre-1.1.5 display string, or a model the provider
 * has retired. The three CLI catalogs share no id, so a value this recognizes
 * names no claude or codex model.
 *
 * That disjointness is what lets a stored target which omits `cli` be pinned to
 * antigravity instead of falling through to the phase's coded default CLI (which
 * is `claude` for every phase): the config schema accepts such a value on a
 * `cli`-less target (`isKnownModel`, `src/config/schema.ts`), and without the pin
 * it would reach `claude --model gemini-4-hydrogen` — a launch that can never
 * succeed, and, for a retired value, one that dispatches the withdrawn string the
 * retirement exists to keep out of a launch (issue #892).
 */
export function isAntigravityModelValue(model: string): boolean {
	return (
		(ANTIGRAVITY_MODELS as readonly string[]).includes(model) ||
		(ANTIGRAVITY_MODEL_SLUGS as readonly string[]).includes(model) ||
		// `Object.hasOwn` rather than a bare lookup for the same reason
		// `splitAntigravityModel` uses it: an inherited `Object.prototype` name in a
		// config value must not masquerade as a known display string.
		Object.hasOwn(LEGACY_ANTIGRAVITY_DISPLAY_STRINGS, model) ||
		migrateRetiredAntigravityModel(model) !== null
	);
}

/**
 * The CLI a stored model value pins when it omits `cli`, or `undefined` when it
 * pins none. The single place the config boundary (`AgentTargetSchema`,
 * `src/config/schema.ts`) and the dashboard's selectors agree on the pin, so the
 * screen shows the CLI the worker will actually run.
 *
 * A target that omits `cli` runs on the phase's coded default, which is `claude`
 * for every phase (`src/pipeline/*.ts`), so a pin matters exactly where that
 * default is wrong:
 *
 * - **antigravity**, for any of its forms — logical id, combined slug, legacy
 *   display string, retired id. No other catalog contains them, so the value can
 *   only have meant antigravity, and unpinned it reached `claude --model
 *   gemini-3.…-flash` (issue #892).
 * - **codex**, for a *retired* codex id. That is the value whose whole point is
 *   being migrated: unpinned it would skip both the hop onto the live replacement
 *   and the substitution warning, and dispatch to `claude` the very id the Codex
 *   API answers with a 400 (issue #893). A **live** codex id is deliberately left
 *   unpinned — it has always run on the phase's coded default CLI and still does;
 *   changing that is its own question, not one a retirement answers.
 */
export function pinnedCliForModel(model: string): AgentCli | undefined {
	if (isAntigravityModelValue(model)) return 'antigravity';
	if (migrateRetiredCodexModel(model)) return 'codex';
	return undefined;
}

/** Look up a logical model's capability, or `undefined` if unknown for that CLI. */
export function capabilityFor(cli: AgentCli, model: string): ModelCapability | undefined {
	return MODEL_CAPABILITIES[cli]?.find((m) => m.id === model);
}

/** The normalized reasoning levels a (cli, model) supports — empty if none/unknown. */
export function reasoningChoicesFor(cli: AgentCli, model: string): readonly ReasoningLevel[] {
	return capabilityFor(cli, model)?.reasoningChoices ?? [];
}

/**
 * Resolve a stored antigravity model value that isn't already a live logical id
 * into the `{ model, reasoning? }` selection it means. Recognizes today's
 * `agy models` slug (`gemini-4-hydrogen-high`), the retired pre-1.1.5 display
 * string (`"Gemini 3.6 Flash (High)"`) a legacy config may still carry, and a
 * retired model's id or slugs — which resolve to that model's live replacement
 * (`RETIRED_ANTIGRAVITY_MODELS`), tagged with `retiredFrom`. Returns `null` when
 * the value is none of those — a current logical id, or a string we don't know —
 * so callers keep treating it as an already-logical id.
 *
 * Every reader of a stored antigravity model goes through here (the config
 * schema's parse-time migration, the dashboard's selectors, `resolveModelLaunch`)
 * precisely so no call site can forget one of these hops.
 */
export function splitAntigravityModel(model: string): ModelSelection | null {
	for (const cap of ANTIGRAVITY_CAPABILITIES) {
		if (cap.fixedVariant === model) return { model: cap.id };
		for (const [level, variant] of Object.entries(cap.variantByReasoning ?? {})) {
			if (variant === model) return { model: cap.id, reasoning: level as ReasoningLevel };
		}
	}
	// `Object.hasOwn` (not `model in …` / a bare lookup) so an inherited
	// `Object.prototype` name (`"toString"`, `"constructor"`, …) in a config value
	// can't masquerade as a known display string.
	const legacy = Object.hasOwn(LEGACY_ANTIGRAVITY_DISPLAY_STRINGS, model)
		? LEGACY_ANTIGRAVITY_DISPLAY_STRINGS[model]
		: undefined;
	// A display string can name a model that has since been retired ("Gemini 3.5
	// Flash (High)"), so the two hops compose: decompose first, then migrate the
	// logical id it decomposed to, keeping the level the string carried.
	if (legacy) {
		const retired = migrateRetiredAntigravityModel(legacy.model);
		return retired
			? { ...retired, reasoning: legacy.reasoning ?? retired.reasoning }
			: { ...legacy };
	}
	return migrateRetiredAntigravityModel(model);
}

/**
 * Normalize a stored `(cli, model)` selection into `{ model: logicalId, reasoning? }`.
 * For antigravity this decomposes a legacy combined string and re-points a retired
 * model at its live replacement; for codex it re-points a retired id
 * ({@link RETIRED_CODEX_MODELS}) the same way, with no string to decompose. For
 * every other case the model passes through unchanged and no reasoning is
 * inferred. Used by the config schema and the dashboard so old blobs and new
 * selections share one shape.
 */
export function normalizeModelSelection(cli: AgentCli | undefined, model: string): ModelSelection {
	if (cli === 'antigravity') {
		const split = splitAntigravityModel(model);
		if (split) return split;
	}
	if (cli === 'codex') {
		const migrated = migrateRetiredCodexModel(model);
		if (migrated) return migrated;
	}
	return { model };
}

/** The concrete launch parameters for a (cli, model, reasoning) selection. */
export interface ModelLaunch {
	/** Value passed to `--model`. */
	model: string;
	/** Extra provider args (`--effort …`, `-c model_reasoning_effort=…`), possibly empty. */
	providerArgs: string[];
	/**
	 * The retired model the requested selection named, when it named one — this
	 * launch runs its replacement instead (`RETIRED_ANTIGRAVITY_MODELS`,
	 * `RETIRED_CODEX_MODELS`). Set so the harness logs the substitution: a config
	 * left on a withdrawn model is a configuration problem the operator has to
	 * fix, not something to bury.
	 */
	retiredModel?: string;
}

/**
 * The antigravity half of {@link resolveModelLaunch} — reasoning is encoded in
 * the model slug, never a flag, so the whole resolution is a single `--model`
 * value. Kept a separate function because it is the only per-CLI branch with
 * real logic (three back-compat hops plus the tier lookup), and inlining it puts
 * `resolveModelLaunch` over the cognitive-complexity budget.
 */
function resolveAntigravityLaunch(
	model: string,
	reasoning: ReasoningLevel | undefined,
): ModelLaunch {
	// If `model` is itself a combined string (today's slug or a legacy display
	// string), decompose it so a retired display string re-resolves to the current
	// slug; an explicit combined string wins over a separately-passed reasoning
	// level. A retired model resolves to its replacement here too, and the
	// substitution travels with the launch as `retiredModel`.
	const stored = splitAntigravityModel(model);
	const logicalId = stored?.model ?? model;
	const level = stored?.reasoning ?? reasoning;
	const retired = stored?.retiredFrom ? { retiredModel: stored.retiredFrom } : {};
	const cap = capabilityFor('antigravity', logicalId);
	if (!cap) return { model, providerArgs: [] };
	if (cap.fixedVariant) return { model: cap.fixedVariant, providerArgs: [], ...retired };
	const chosen = level ?? cap.defaultReasoning ?? undefined;
	const slug = chosen ? cap.variantByReasoning?.[chosen] : undefined;
	if (!slug) {
		throw new Error(
			`antigravity model '${logicalId}' has no variant for reasoning '${chosen ?? 'default'}'`,
		);
	}
	return { model: slug, providerArgs: [], ...retired };
}

/**
 * The codex half of {@link resolveModelLaunch}. Reasoning is a plain config
 * override rather than part of the model id, so the only resolution here is the
 * retirement hop: a stored id OpenAI has withdrawn launches its live replacement
 * and reports the substitution, because the API answers the withdrawn id with a
 * `400 … not supported` rather than running anything (issue #893).
 *
 * The requested level rides along unchanged — each replacement still accepts
 * every level the model it replaces did, asserted as a catalog invariant in
 * `tests/unit/harness/models.test.ts`. An unknown id falls through verbatim so
 * `codex` itself fails visibly rather than us silently substituting, the same
 * choice the antigravity half makes.
 */
function resolveCodexLaunch(model: string, reasoning: ReasoningLevel | undefined): ModelLaunch {
	const providerArgs = reasoning ? ['-c', `model_reasoning_effort="${reasoning}"`] : [];
	const retired = migrateRetiredCodexModel(model);
	if (!retired) return { model, providerArgs };
	return { model: retired.model, providerArgs, retiredModel: retired.retiredFrom };
}

/**
 * Resolve how a `(cli, model, reasoning)` selection launches — the per-CLI
 * boundary where the normalized reasoning level becomes provider-specific argv.
 *
 * - claude → `{ model, providerArgs: reasoning ? ['--effort', level] : [] }`
 * - codex  → `{ model, providerArgs: reasoning ? ['-c', 'model_reasoning_effort="level"'] : [] }`,
 *   with a selection naming a model the *provider* has retired resolved to that
 *   model's live replacement and reported as `retiredModel` (issue #893).
 * - antigravity → the combined `agy models` slug in `model`, no provider args.
 *   A combined string already in `model` — today's slug, or a retired pre-1.1.5
 *   display string a legacy config carries — is decomposed and re-resolved to the
 *   current slug, so we never send agy a name its model list no longer contains.
 *   A selection naming a model the *provider* has retired resolves to that
 *   model's live replacement and reports it as `retiredModel`, for the same
 *   reason: agy rejects a withdrawn slug outright. Otherwise the logical id +
 *   reasoning (or the model's default / fixed variant) re-combine; an unknown
 *   logical id falls through to `model` verbatim so `agy` itself fails visibly
 *   rather than us silently substituting.
 *
 * Throws only when an antigravity logical model is known but the requested
 * reasoning maps to no real variant — failing visibly per issue #180 rather
 * than launching a different model.
 */
export function resolveModelLaunch(
	cli: AgentCli,
	model: string | undefined,
	reasoning: ReasoningLevel | undefined,
): ModelLaunch {
	if (!model) return { model: '', providerArgs: [] };

	if (cli === 'claude') {
		return { model, providerArgs: reasoning ? ['--effort', reasoning] : [] };
	}
	if (cli === 'codex') {
		return resolveCodexLaunch(model, reasoning);
	}
	return resolveAntigravityLaunch(model, reasoning);
}
