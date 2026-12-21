import { describe, expect, it } from 'vitest';
import {
	AGENT_MODELS,
	ALL_AGENT_MODELS,
	ANTIGRAVITY_MODEL_SLUGS,
	ANTIGRAVITY_MODELS,
	CLAUDE_MODELS,
	CODEX_MODELS,
	capabilityFor,
	DEFAULT_MODEL_PER_CLI,
	isAntigravityModelValue,
	LEGACY_ANTIGRAVITY_DISPLAY_STRINGS,
	migrateRetiredAntigravityModel,
	migrateRetiredCodexModel,
	normalizeModelSelection,
	pinnedCliForModel,
	REASONING_LEVELS,
	RETIRED_ANTIGRAVITY_MODELS,
	RETIRED_CODEX_MODELS,
	reasoningChoicesFor,
	resolveModelLaunch,
	splitAntigravityModel,
} from '@/harness/models.js';

describe('AGENT_MODELS', () => {
	it('keys exactly the three known CLIs', () => {
		expect(Object.keys(AGENT_MODELS).sort()).toEqual(['antigravity', 'claude', 'codex']);
	});

	it('maps each CLI to its own model list', () => {
		expect(AGENT_MODELS.claude).toBe(CLAUDE_MODELS);
		expect(AGENT_MODELS.antigravity).toBe(ANTIGRAVITY_MODELS);
		expect(AGENT_MODELS.codex).toBe(CODEX_MODELS);
	});

	it('has no overlap between any two lists (each model name is unambiguous per-cli)', () => {
		const all = [CLAUDE_MODELS, ANTIGRAVITY_MODELS, CODEX_MODELS] as const;
		for (let i = 0; i < all.length; i++) {
			for (let j = i + 1; j < all.length; j++) {
				const overlap = (all[i] as readonly string[]).filter((m) =>
					(all[j] as readonly string[]).includes(m),
				);
				expect(overlap).toEqual([]);
			}
		}
	});
});

describe('ALL_AGENT_MODELS', () => {
	it('is the union of all per-cli lists', () => {
		expect(ALL_AGENT_MODELS).toEqual([...CLAUDE_MODELS, ...ANTIGRAVITY_MODELS, ...CODEX_MODELS]);
	});
});

describe('REASONING_LEVELS', () => {
	it('is the union across CLIs, with ultra above max', () => {
		expect(REASONING_LEVELS).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
	});

	it('offers ultra only on the codex models that accept it (issue #893)', () => {
		// `ultra` is a codex level; claude's `--effort` has no such value, so a claude
		// model offering it would launch a flag value the CLI rejects. The two codex
		// entries below cap lower than their siblings and must not gain it either.
		for (const model of CLAUDE_MODELS) {
			expect(reasoningChoicesFor('claude', model), model).not.toContain('ultra');
		}
		for (const model of ANTIGRAVITY_MODELS) {
			expect(reasoningChoicesFor('antigravity', model), model).not.toContain('ultra');
		}
		const withUltra = CODEX_MODELS.filter((model) =>
			reasoningChoicesFor('codex', model).includes('ultra'),
		);
		expect(withUltra).toEqual(['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra']);
	});
});

describe('reasoningChoicesFor', () => {
	it('exposes claude effort levels for effort-capable models', () => {
		expect(reasoningChoicesFor('claude', 'sonnet')).toEqual([
			'low',
			'medium',
			'high',
			'xhigh',
			'max',
		]);
	});

	it('exposes each codex model’s own range and default (issue #893)', () => {
		// Verified against codex-cli 0.153.4's embedded catalog. Both halves are
		// per-model: SWARM used to hardcode `medium` for every entry, running Astra
		// and Sol heavier than the CLI itself would.
		const expected = {
			'gpt-6-astra': { choices: REASONING_LEVELS, default: 'low' },
			'gpt-5.6-sol': { choices: REASONING_LEVELS, default: 'low' },
			'gpt-5.6-terra': { choices: REASONING_LEVELS, default: 'medium' },
			'gpt-5.6-luna': { choices: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' },
			'gpt-5.5': { choices: ['low', 'medium', 'high', 'xhigh'], default: 'medium' },
		} as const;
		// The catalog offers exactly these ids, so a retirement or an addition that
		// forgets this table fails here rather than in a 400 at launch.
		expect(CODEX_MODELS).toEqual(Object.keys(expected));
		for (const [model, { choices, default: def }] of Object.entries(expected)) {
			expect(reasoningChoicesFor('codex', model), model).toEqual(choices);
			expect(capabilityFor('codex', model)?.defaultReasoning, model).toBe(def);
		}
	});

	it('exposes no reasoning for Haiku (no --effort support)', () => {
		expect(reasoningChoicesFor('claude', 'haiku')).toEqual([]);
		expect(capabilityFor('claude', 'haiku')?.defaultReasoning).toBeNull();
	});

	it('offers exactly the agy 1.6.1 models, each with low through xhigh (issue #1486)', () => {
		// Hydrogen first: it is the coded default, so the selector opens on it.
		expect(ANTIGRAVITY_MODELS).toEqual(['gemini-4-hydrogen', 'gemini-helium']);
		expect(capabilityFor('antigravity', 'gemini-4-hydrogen')?.label).toBe('Gemini 4 Hydrogen');
		expect(capabilityFor('antigravity', 'gemini-helium')?.label).toBe('Gemini Helium');
		for (const model of ANTIGRAVITY_MODELS) {
			expect(reasoningChoicesFor('antigravity', model), model).toEqual([
				'low',
				'medium',
				'high',
				'xhigh',
			]);
			expect(capabilityFor('antigravity', model)?.defaultReasoning, model).toBe('medium');
		}
	});

	it('returns an empty list for an unknown model', () => {
		expect(reasoningChoicesFor('claude', 'nonsense')).toEqual([]);
	});
});

describe('resolveModelLaunch', () => {
	it('maps claude reasoning to a separate --effort flag', () => {
		expect(resolveModelLaunch('claude', 'sonnet', 'high')).toEqual({
			model: 'sonnet',
			providerArgs: ['--effort', 'high'],
		});
	});

	it('omits the claude effort flag when no reasoning is set', () => {
		expect(resolveModelLaunch('claude', 'sonnet', undefined)).toEqual({
			model: 'sonnet',
			providerArgs: [],
		});
	});

	it('maps codex reasoning to a -c model_reasoning_effort config override', () => {
		expect(resolveModelLaunch('codex', 'gpt-5.6-terra', 'xhigh')).toEqual({
			model: 'gpt-5.6-terra',
			providerArgs: ['-c', 'model_reasoning_effort="xhigh"'],
		});
	});

	it('carries ultra through to codex as its own effort value (issue #893)', () => {
		// The level codex accepts above `max`, and the reason `REASONING_LEVELS` is no
		// longer claude's enum. It must reach the CLI verbatim, not clamp to `max`.
		expect(resolveModelLaunch('codex', 'gpt-6-astra', 'ultra')).toEqual({
			model: 'gpt-6-astra',
			providerArgs: ['-c', 'model_reasoning_effort="ultra"'],
		});
	});

	it('folds antigravity reasoning into the combined --model slug, no flag', () => {
		expect(resolveModelLaunch('antigravity', 'gemini-4-hydrogen', 'high')).toEqual({
			model: 'gemini-4-hydrogen-high',
			providerArgs: [],
		});
	});

	it('emits only the slugs `agy models` lists on agy 1.6.1 (issue #1486)', () => {
		// The full set agy 1.6.1 serves, verbatim. A slug outside it is rejected in
		// print mode before a turn runs, so this pins every launch target.
		const agy161 = [
			'gemini-helium-high',
			'gemini-helium-xhigh',
			'gemini-helium-medium',
			'gemini-helium-low',
			'gemini-4-hydrogen-high',
			'gemini-4-hydrogen-xhigh',
			'gemini-4-hydrogen-medium',
			'gemini-4-hydrogen-low',
		];
		expect([...ANTIGRAVITY_MODEL_SLUGS].sort()).toEqual([...agy161].sort());
		const launched = new Set<string>();
		for (const model of ANTIGRAVITY_MODELS) {
			launched.add(resolveModelLaunch('antigravity', model, undefined).model);
			for (const level of reasoningChoicesFor('antigravity', model)) {
				launched.add(resolveModelLaunch('antigravity', model, level).model);
			}
		}
		expect([...launched].sort()).toEqual([...agy161].sort());
	});

	it('falls back to the antigravity model default slug when reasoning is omitted', () => {
		// What an unconfigured Antigravity phase launches: the coded default model at
		// its default tier.
		expect(
			resolveModelLaunch('antigravity', DEFAULT_MODEL_PER_CLI.antigravity, undefined).model,
		).toBe('gemini-4-hydrogen-medium');
		expect(resolveModelLaunch('antigravity', 'gemini-helium', undefined).model).toBe(
			'gemini-helium-medium',
		);
	});

	it('re-emits a slug already in model verbatim', () => {
		expect(resolveModelLaunch('antigravity', 'gemini-helium-xhigh', undefined)).toEqual({
			model: 'gemini-helium-xhigh',
			providerArgs: [],
		});
	});

	it('translates a retired display string to today’s slug (back-compat)', () => {
		expect(resolveModelLaunch('antigravity', 'Gemini 3.1 Pro (High)', undefined)).toEqual({
			model: 'gemini-4-hydrogen-high',
			providerArgs: [],
			retiredModel: 'gemini-3.1-pro',
		});
	});

	it('fails visibly when an antigravity model has no variant for the requested reasoning', () => {
		// Neither live model offers `max` — it maps to no real variant.
		expect(() => resolveModelLaunch('antigravity', 'gemini-4-hydrogen', 'max')).toThrow(/variant/);
	});
});

describe('splitAntigravityModel / normalizeModelSelection', () => {
	it('decomposes both slugs and retired display strings into a logical id + reasoning', () => {
		expect(splitAntigravityModel('gemini-4-hydrogen-xhigh')).toEqual({
			model: 'gemini-4-hydrogen',
			reasoning: 'xhigh',
		});
		expect(splitAntigravityModel('gemini-helium-low')).toEqual({
			model: 'gemini-helium',
			reasoning: 'low',
		});
		// A live logical id is already the shape callers want — nothing to resolve.
		expect(splitAntigravityModel('gemini-4-hydrogen')).toBeNull();
		expect(splitAntigravityModel('gemini-helium')).toBeNull();
	});

	it('does not treat an Object.prototype name as a recognized display string', () => {
		for (const proto of ['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf']) {
			expect(splitAntigravityModel(proto)).toBeNull();
		}
	});

	it('round-trips every slug back to the same launch slug', () => {
		for (const slug of ANTIGRAVITY_MODEL_SLUGS) {
			const split = splitAntigravityModel(slug);
			expect(split).not.toBeNull();
			const launched = resolveModelLaunch('antigravity', split?.model as string, split?.reasoning);
			expect(launched.model).toBe(slug);
		}
	});

	it('normalizes legacy/retired values, leaving live selections untouched', () => {
		expect(normalizeModelSelection('antigravity', 'gemini-helium-high')).toEqual({
			model: 'gemini-helium',
			reasoning: 'high',
		});
		expect(normalizeModelSelection('antigravity', 'Gemini 3.6 Flash (Low)')).toEqual({
			model: 'gemini-4-hydrogen',
			reasoning: 'low',
			retiredFrom: 'gemini-3.6-flash',
		});
		expect(normalizeModelSelection('antigravity', 'gemini-4-hydrogen')).toEqual({
			model: 'gemini-4-hydrogen',
		});
		expect(normalizeModelSelection('codex', 'gpt-5.4')).toEqual({
			model: 'gpt-5.5',
			retiredFrom: 'gpt-5.4',
		});
		expect(normalizeModelSelection('claude', 'sonnet')).toEqual({ model: 'sonnet' });
		expect(normalizeModelSelection('codex', 'gpt-5.6-sol')).toEqual({ model: 'gpt-5.6-sol' });
	});
});

describe('capabilityFor', () => {
	it('reports the known/default reasoning per model', () => {
		expect(capabilityFor('claude', 'sonnet')?.defaultReasoning).toBe('high');
		expect(capabilityFor('codex', 'gpt-6-astra')?.defaultReasoning).toBe('low');
		expect(capabilityFor('codex', 'gpt-5.6-terra')?.defaultReasoning).toBe('medium');
		expect(capabilityFor('antigravity', 'gemini-4-hydrogen')?.defaultReasoning).toBe('medium');
		expect(capabilityFor('antigravity', 'gemini-helium')?.defaultReasoning).toBe('medium');
	});
});

describe('DEFAULT_MODEL_PER_CLI', () => {
	it('names a model the CLI’s own catalog still lists', () => {
		// The defect behind issue #892: the coded antigravity default outlived the
		// model it named, so every phase falling through to it failed on spawn.
		for (const [cli, model] of Object.entries(DEFAULT_MODEL_PER_CLI)) {
			expect(capabilityFor(cli as keyof typeof DEFAULT_MODEL_PER_CLI, model)).toBeDefined();
		}
	});

	it('defaults antigravity to Gemini 4 Hydrogen (issue #1486)', () => {
		expect(DEFAULT_MODEL_PER_CLI.antigravity).toBe('gemini-4-hydrogen');
	});
});

describe('RETIRED_ANTIGRAVITY_MODELS', () => {
	/** Every model agy has withdrawn: 3.5 Flash by 1.1.28, the rest by 1.6.1. */
	const WITHDRAWN = [
		'gemini-3.5-flash',
		'gemini-3.8-flash',
		'gemini-3.7-flash',
		'gemini-3.6-flash',
		'gemini-3.1-pro',
		'claude-sonnet-4.6',
		'claude-opus-4.6',
		'gpt-oss-120b',
	];

	/** Every stored form of a retired model: its id, its slugs, and the display strings naming it. */
	const retiredValues = (retired: (typeof RETIRED_ANTIGRAVITY_MODELS)[number]): string[] => [
		retired.id,
		...(retired.fixedVariant ? [retired.fixedVariant] : []),
		...Object.values(retired.variantByReasoning ?? {}),
		...Object.entries(LEGACY_ANTIGRAVITY_DISPLAY_STRINGS)
			.filter(([, legacy]) => legacy.model === retired.id)
			.map(([display]) => display),
	];

	it('covers every model agy has withdrawn (issues #892, #1486)', () => {
		expect(RETIRED_ANTIGRAVITY_MODELS.map((m) => m.id).sort()).toEqual([...WITHDRAWN].sort());
		// Retired means gone from every list SWARM can select or launch from.
		for (const retired of RETIRED_ANTIGRAVITY_MODELS) {
			expect(ANTIGRAVITY_MODELS).not.toContain(retired.id);
			expect(capabilityFor('antigravity', retired.id)).toBeUndefined();
			for (const slug of [
				...(retired.fixedVariant ? [retired.fixedVariant] : []),
				...Object.values(retired.variantByReasoning ?? {}),
			]) {
				expect(ANTIGRAVITY_MODEL_SLUGS).not.toContain(slug);
			}
		}
	});

	it('resolves every retirement to a live model in one step', () => {
		// A `replacedBy` naming another retired model would be a dead hop: the
		// migration is single-step, so it would launch a withdrawn id.
		for (const retired of RETIRED_ANTIGRAVITY_MODELS) {
			expect(capabilityFor('antigravity', retired.replacedBy), retired.id).toBeDefined();
			expect(migrateRetiredAntigravityModel(retired.replacedBy), retired.id).toBeNull();
		}
	});

	it('replaces each retired model with a live one that keeps its reasoning tiers', () => {
		// A replacement with narrower tiers would make a stored level resolve to no
		// variant, which `resolveModelLaunch` throws on — i.e. the same failing
		// launch this set exists to prevent.
		for (const retired of RETIRED_ANTIGRAVITY_MODELS) {
			const replacement = capabilityFor('antigravity', retired.replacedBy);
			expect(replacement).toBeDefined();
			for (const level of Object.keys(retired.variantByReasoning ?? {})) {
				expect(replacement?.reasoningChoices, `${retired.id} → ${level}`).toContain(level);
			}
		}
	});

	it('ends every legacy display string on a live model', () => {
		for (const display of Object.keys(LEGACY_ANTIGRAVITY_DISPLAY_STRINGS)) {
			const split = splitAntigravityModel(display);
			expect(capabilityFor('antigravity', split?.model ?? ''), display).toBeDefined();
		}
	});

	it('migrates the retired id, its slugs, and its legacy display strings alike', () => {
		expect(migrateRetiredAntigravityModel('gemini-3.6-flash')).toEqual({
			model: 'gemini-4-hydrogen',
			retiredFrom: 'gemini-3.6-flash',
		});
		expect(splitAntigravityModel('gemini-3.8-flash-low')).toEqual({
			model: 'gemini-4-hydrogen',
			reasoning: 'low',
			retiredFrom: 'gemini-3.8-flash',
		});
		expect(splitAntigravityModel('claude-opus-4-6-thinking')).toEqual({
			model: 'gemini-4-hydrogen',
			retiredFrom: 'claude-opus-4.6',
		});
		// 3.5 Flash used to hop onto 3.6 Flash, itself now retired: the warning still
		// names the model the config stored, not the intermediate.
		expect(splitAntigravityModel('Gemini 3.5 Flash (High)')).toEqual({
			model: 'gemini-4-hydrogen',
			reasoning: 'high',
			retiredFrom: 'gemini-3.5-flash',
		});
		expect(splitAntigravityModel('Claude Sonnet 4.6 (Thinking)')).toEqual({
			model: 'gemini-4-hydrogen',
			retiredFrom: 'claude-sonnet-4.6',
		});
		expect(migrateRetiredAntigravityModel('gemini-4-hydrogen')).toBeNull();
		expect(migrateRetiredAntigravityModel('gemini-helium')).toBeNull();
	});

	it('launches the replacement for every retired value, and reports the substitution', () => {
		for (const retired of RETIRED_ANTIGRAVITY_MODELS) {
			for (const value of retiredValues(retired)) {
				const launch = resolveModelLaunch('antigravity', value, undefined);
				// Nothing SWARM dispatches may emit a withdrawn slug on `--model`.
				expect(ANTIGRAVITY_MODEL_SLUGS, value).toContain(launch.model);
				expect(launch.model, value).toMatch(/^gemini-4-hydrogen-/);
				expect(launch.retiredModel, value).toBe(retired.id);
			}
		}
		// The stored reasoning level survives the hop rather than resetting to the
		// replacement's default.
		expect(resolveModelLaunch('antigravity', 'gemini-3.5-flash-low', undefined).model).toBe(
			'gemini-4-hydrogen-low',
		);
		expect(resolveModelLaunch('antigravity', 'gemini-3.6-flash', 'high').model).toBe(
			'gemini-4-hydrogen-high',
		);
		expect(resolveModelLaunch('antigravity', 'gemini-3.1-pro-low', undefined).model).toBe(
			'gemini-4-hydrogen-low',
		);
		// A retired fixed-variant model carried no level, so it lands on the default.
		for (const fixed of ['claude-sonnet-4.6', 'claude-opus-4.6', 'gpt-oss-120b']) {
			expect(resolveModelLaunch('antigravity', fixed, undefined).model, fixed).toBe(
				'gemini-4-hydrogen-medium',
			);
		}
	});

	it('reports no substitution for a live selection', () => {
		expect(
			resolveModelLaunch('antigravity', 'gemini-helium', 'xhigh').retiredModel,
		).toBeUndefined();
		expect(resolveModelLaunch('claude', 'sonnet', 'high').retiredModel).toBeUndefined();
	});
});

describe('RETIRED_CODEX_MODELS', () => {
	it('covers both GPT-5.4 entries, retired 2026-08-31', () => {
		expect(RETIRED_CODEX_MODELS.map((m) => m.id)).toEqual(['gpt-5.4', 'gpt-5.4-mini']);
		// Retired means gone from every list SWARM can select or launch from — the API
		// answers either id with a 400, so offering one is offering a dead phase.
		for (const retired of RETIRED_CODEX_MODELS) {
			expect(CODEX_MODELS).not.toContain(retired.id);
			expect(ALL_AGENT_MODELS).not.toContain(retired.id);
			expect(capabilityFor('codex', retired.id)).toBeUndefined();
		}
	});

	it('replaces each retired model with a live one that still accepts its levels', () => {
		// A replacement with a narrower range would send codex an effort it rejects —
		// i.e. the same failing launch this set exists to prevent.
		for (const retired of RETIRED_CODEX_MODELS) {
			const replacement = capabilityFor('codex', retired.replacedBy);
			expect(replacement, retired.replacedBy).toBeDefined();
			for (const level of retired.reasoningChoices) {
				expect(replacement?.reasoningChoices, `${retired.id} → ${level}`).toContain(level);
			}
		}
	});

	it('migrates a retired id and leaves a live one alone', () => {
		expect(migrateRetiredCodexModel('gpt-5.4')).toEqual({
			model: 'gpt-5.5',
			retiredFrom: 'gpt-5.4',
		});
		expect(migrateRetiredCodexModel('gpt-5.4-mini')).toEqual({
			model: 'gpt-5.5',
			retiredFrom: 'gpt-5.4-mini',
		});
		expect(migrateRetiredCodexModel('gpt-5.5')).toBeNull();
		expect(migrateRetiredCodexModel('gpt-6-astra')).toBeNull();
	});

	it('launches the replacement for every retired id, reporting the substitution', () => {
		for (const retired of RETIRED_CODEX_MODELS) {
			const launch = resolveModelLaunch('codex', retired.id, 'high');
			// Nothing SWARM dispatches may put a withdrawn id on `--model`.
			expect(launch.model).toBe(retired.replacedBy);
			expect(CODEX_MODELS).toContain(launch.model);
			expect(launch.retiredModel).toBe(retired.id);
			// The stored level survives the hop rather than resetting to a default.
			expect(launch.providerArgs).toEqual(['-c', 'model_reasoning_effort="high"']);
		}
	});

	it('reports no substitution for a live codex selection', () => {
		expect(resolveModelLaunch('codex', 'gpt-6-astra', 'ultra').retiredModel).toBeUndefined();
		expect(resolveModelLaunch('codex', 'gpt-5.5', undefined).retiredModel).toBeUndefined();
	});

	it('passes an unknown codex id through so codex itself fails visibly', () => {
		expect(resolveModelLaunch('codex', 'gpt-9.9-nonsense', undefined)).toEqual({
			model: 'gpt-9.9-nonsense',
			providerArgs: [],
		});
	});
});

describe('pinnedCliForModel', () => {
	it('pins antigravity for every form it can store', () => {
		for (const value of [
			...ANTIGRAVITY_MODELS,
			...ANTIGRAVITY_MODEL_SLUGS,
			...Object.keys(LEGACY_ANTIGRAVITY_DISPLAY_STRINGS),
			...RETIRED_ANTIGRAVITY_MODELS.map((retired) => retired.id),
		]) {
			expect(pinnedCliForModel(value), value).toBe('antigravity');
		}
	});

	it('pins codex for a retired codex id, so the migration is not bypassed', () => {
		// Without the pin the value runs on the phase's coded default CLI (`claude`
		// for every phase), which both skips the hop onto the replacement and takes
		// the withdrawn id to `claude --model`.
		for (const retired of RETIRED_CODEX_MODELS) {
			expect(pinnedCliForModel(retired.id), retired.id).toBe('codex');
		}
	});

	it('pins nothing for a claude alias, a live codex id, or an unknown string', () => {
		// claude is already every phase's coded default, so its aliases need no pin;
		// a live codex id keeps running on that default exactly as it did before
		// issue #893 — the pin is scoped to the values a retirement has to migrate.
		for (const value of [...CLAUDE_MODELS, ...CODEX_MODELS, 'gemini-9.9-flash', '', 'toString']) {
			expect(pinnedCliForModel(value), value).toBeUndefined();
		}
	});
});

describe('isAntigravityModelValue', () => {
	it('recognizes every antigravity form a config can store', () => {
		// The predicate a `cli`-less target is pinned by: logical ids, today's
		// combined slugs, the pre-1.1.5 display strings, and a retired model's id and
		// slugs must all be recognized, or such a target falls through to the coded
		// default CLI (claude) and fails on spawn.
		for (const value of [
			...ANTIGRAVITY_MODELS,
			...ANTIGRAVITY_MODEL_SLUGS,
			...Object.keys(LEGACY_ANTIGRAVITY_DISPLAY_STRINGS),
			...RETIRED_ANTIGRAVITY_MODELS.flatMap((retired) => [
				retired.id,
				...(retired.fixedVariant ? [retired.fixedVariant] : []),
				...Object.values(retired.variantByReasoning ?? {}),
			]),
		]) {
			expect(isAntigravityModelValue(value), value).toBe(true);
		}
	});

	it('claims no claude or codex model, and no unknown string', () => {
		// The pin is only safe because the catalogs are disjoint (asserted above for
		// `AGENT_MODELS`), so a claude alias or a codex id — retired ones included,
		// which are still stored by configs and pin `codex` instead — must never match.
		for (const value of [
			...CLAUDE_MODELS,
			...CODEX_MODELS,
			...RETIRED_CODEX_MODELS.map((retired) => retired.id),
		]) {
			expect(isAntigravityModelValue(value), value).toBe(false);
		}
		expect(isAntigravityModelValue('gemini-9.9-flash')).toBe(false);
		expect(isAntigravityModelValue('')).toBe(false);
		// An inherited `Object.prototype` name must not read as a display string.
		expect(isAntigravityModelValue('toString')).toBe(false);
		expect(isAntigravityModelValue('constructor')).toBe(false);
	});
});
