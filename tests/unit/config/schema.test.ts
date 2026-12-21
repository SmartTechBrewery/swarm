import { describe, expect, it } from 'vitest';
import {
	type AgentConfig,
	AgentConfigSchema,
	AgentsConfigSchema,
	CUSTOM_PROMPT_MAX_LENGTH,
	PipelineConfigSchema,
	PROJECT_DEFAULTS,
	ProjectConfigSchema,
	ProjectRecordSchema,
	SwarmConfigSchema,
	validateConfig,
	type WorktreeRetentionConfig,
} from '@/config/schema.js';
import { ANTIGRAVITY_MODEL_SLUGS, resolveModelLaunch } from '@/harness/models.js';
import { requireGitHubProjectsConfig } from '@/integrations/pm/github-projects/config-schema.js';
import { SCM_TYPES } from '@/scm/types.js';
import {
	createMockJiraProjectConfig,
	createMockLinearProjectConfig,
	createMockProjectConfig,
	createMockProjectRecord,
	createMockTrelloProjectConfig,
} from '../../helpers/factories.js';

describe('ProjectConfigSchema', () => {
	it('accepts a fully-specified project', () => {
		const project = createMockProjectConfig();
		const pm = requireGitHubProjectsConfig(project);
		expect(project.repo).toBe('SmartTechBrewery/swarm');
		expect(project.credentials.reviewer).toBe('SCM_TOKEN_REVIEWER');
		expect(project.pm.type).toBe('github-projects');
		expect(pm.statusFieldId).toBe('PVTSSF_lAHOAC3TF84BcNwDzhW4MKo');
	});

	it('applies worktree/branch defaults when omitted', () => {
		const project = ProjectConfigSchema.parse({
			id: 'swarm',
			name: 'swarm',
			repo: 'SmartTechBrewery/swarm',
			repoRoot: '/Users/dev/swarm/swarm',
			pm: {
				type: 'github-projects',
				projectId: 'PVT_x',
				statusFieldId: 'PVTSSF_y',
				statusOptions: { backlog: 'opt-1' },
			},
			credentials: {
				implementer: 'A',
				reviewer: 'B',
				webhookSecret: 'C',
			},
		});
		expect(project.worktreeRoot).toBe(PROJECT_DEFAULTS.worktreeRoot);
		expect(project.baseBranch).toBe(PROJECT_DEFAULTS.baseBranch);
		expect(project.branchPrefix).toBe(PROJECT_DEFAULTS.branchPrefix);
	});

	it('rejects a repo that is not owner/repo', () => {
		expect(() => createMockProjectConfig({ repo: 'not-a-slug' })).toThrow(/owner\/repo/);
	});
});

// Issue #684: the four per-repository fields leave the project's top level and become
// entries of `repositories` on the *record*. `ProjectConfigSchema` above is that record
// scoped to one entry, which is why none of its cases changed.
describe('ProjectRecordSchema', () => {
	/** The shared half of a record, so each case states only the list under test. */
	const shared = {
		id: 'swarm',
		name: 'swarm',
		repoRoot: '/Users/dev/swarm/swarm',
		pm: {
			type: 'github-projects',
			projectId: 'PVT_x',
			statusFieldId: 'PVTSSF_y',
			statusOptions: { backlog: 'opt-1' },
		},
		credentials: {
			reviewer: 'B',
			webhookSecret: 'C',
			pm: { 'github-projects': { apiToken: 'PM_GITHUB_PROJECTS_TOKEN' } },
		},
	};

	it('applies the branch defaults per entry, not per project', () => {
		const record = ProjectRecordSchema.parse({
			...shared,
			repositories: [{ repo: 'SmartTechBrewery/swarm' }],
		});
		expect(record.repositories).toEqual([
			{
				repo: 'SmartTechBrewery/swarm',
				baseBranch: PROJECT_DEFAULTS.baseBranch,
				branchPrefix: PROJECT_DEFAULTS.branchPrefix,
			},
		]);
	});

	// Issue #727 dropped the per-repository override: a project has one SCM provider and
	// every repository it owns lives on it. An unmigrated config must still load, so a
	// stored `scm` is accepted and stripped rather than rejected — including one that
	// differs from the project's, which could never have run (its credentials are
	// resolved under `project.scm` alone and there is nowhere to enter another
	// provider's).
	it('accepts a stored per-repository scm and drops it, project-level one intact', () => {
		const record = ProjectRecordSchema.parse({
			...shared,
			scm: 'github',
			repositories: [{ repo: 'SmartTechBrewery/swarm', scm: 'gitlab' }],
		});
		expect(record.scm).toBe('github');
		expect(record.repositories[0]).toEqual({
			repo: 'SmartTechBrewery/swarm',
			baseBranch: PROJECT_DEFAULTS.baseBranch,
			branchPrefix: PROJECT_DEFAULTS.branchPrefix,
		});
	});

	it('rejects a project that owns no repository', () => {
		expect(() => ProjectRecordSchema.parse({ ...shared, repositories: [] })).toThrow();
	});

	it('rejects an entry whose repo is not owner/repo', () => {
		expect(() =>
			ProjectRecordSchema.parse({ ...shared, repositories: [{ repo: 'not-a-slug' }] }),
		).toThrow(/owner\/repo/);
	});

	// Issue #1089: the segment count is the provider's, checked against `project.scm`.
	describe('repository coordinates (issue #1089)', () => {
		it('accepts an Azure DevOps organization/project/repository', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				scm: 'azure-devops',
				repositories: [{ repo: 'Org/My Project/Repo' }],
			});
			expect(record.repositories[0]?.repo).toBe('Org/My Project/Repo');
		});

		it.each([
			['github'],
			['bitbucket'],
			['gitlab'],
			[undefined],
		] as const)('rejects three segments on %s, naming the expected format', (scm) => {
			expect(() =>
				ProjectRecordSchema.parse({
					...shared,
					...(scm ? { scm } : {}),
					repositories: [{ repo: 'org/project/repo' }],
				}),
			).toThrow(/has 3 segments, but .* expects 2: .*\//);
		});

		it('rejects two segments on Azure DevOps', () => {
			expect(() =>
				ProjectRecordSchema.parse({
					...shared,
					scm: 'azure-devops',
					repositories: [{ repo: 'project/repo' }],
				}),
			).toThrow(/expects 3: .*organization\/project\/repository/);
		});

		it('rejects four segments on any provider', () => {
			expect(() =>
				ProjectRecordSchema.parse({
					...shared,
					scm: 'azure-devops',
					repositories: [{ repo: 'a/b/c/d' }],
				}),
			).toThrow(/organization\/project\/repository/);
		});

		it('reports a mismatch at the offending entry’s own path', () => {
			const result = ProjectRecordSchema.safeParse({
				...shared,
				scm: 'github',
				repositories: [{ repo: 'acme/one' }, { repo: 'acme/two/three' }],
			});
			expect(result.success).toBe(false);
			expect(result.error?.issues.map((issue) => issue.path)).toEqual([
				['repositories', 1, 'repo'],
			]);
		});

		it('checks the scoped config’s one repo the same way', () => {
			expect(createMockProjectConfig({ scm: 'azure-devops', repo: 'org/project/repo' }).repo).toBe(
				'org/project/repo',
			);
			const result = ProjectConfigSchema.safeParse({
				...createMockProjectConfig(),
				scm: 'gitlab',
				repo: 'group/sub/project',
			});
			expect(result.success).toBe(false);
			expect(result.error?.issues.map((issue) => [issue.path, issue.message])).toEqual([
				[['repo'], expect.stringMatching(/SCM provider 'gitlab' expects 2: "namespace\/project"/)],
			]);
		});

		// Nothing registers `azure-devops` yet, so its role check (rule 2) is skipped.
		it('accepts an azure-devops credentials.scm block', () => {
			const project = createMockProjectConfig({
				scm: 'azure-devops',
				repo: 'org/project/repo',
				credentials: {
					scm: { 'azure-devops': { reviewer: 'AZURE_DEVOPS_TOKEN_REVIEWER' } },
					pm: { 'github-projects': { apiToken: 'PM_GITHUB_PROJECTS_TOKEN' } },
				},
			});
			expect(project.credentials.scm?.['azure-devops']?.reviewer).toBe(
				'AZURE_DEVOPS_TOKEN_REVIEWER',
			);
		});
	});

	// Issue #684 phase 2 lifted phase 1's one-entry cap: the chosen repository now
	// travels from webhook ingress through the durable dispatch and the run row to the
	// worker (`repositoryForJob`), so a webhook from repository B can no longer run
	// against repository A. Each entry keeps its own defaults; the first is the
	// project's default repository.
	it('accepts several repositories, each defaulted independently', () => {
		const record = ProjectRecordSchema.parse({
			...shared,
			repositories: [
				{ repo: 'acme/one' },
				{ repo: 'acme/two', baseBranch: 'develop', branchPrefix: 'task-' },
				{ repo: 'acme/three', branchPrefix: 'work-' },
			],
		});
		expect(record.repositories).toEqual([
			{
				repo: 'acme/one',
				baseBranch: PROJECT_DEFAULTS.baseBranch,
				branchPrefix: PROJECT_DEFAULTS.branchPrefix,
			},
			{ repo: 'acme/two', baseBranch: 'develop', branchPrefix: 'task-' },
			{
				repo: 'acme/three',
				baseBranch: PROJECT_DEFAULTS.baseBranch,
				branchPrefix: 'work-',
			},
		]);
	});

	// Issue #686 phase 1: a repository entry declares the provider-native id a board
	// card carries to claim it. Uniqueness within the project is a parse error, so
	// `swarm config apply` catches it rather than a dispatch discovering it later.
	it('accepts distinct routing tokens, and an entry that declares none', () => {
		const record = ProjectRecordSchema.parse({
			...shared,
			repositories: [
				{ repo: 'acme/one', pmRoutingToken: 'component-1' },
				{ repo: 'acme/two', pmRoutingToken: 'component-2' },
				{ repo: 'acme/three' },
			],
		});
		expect(record.repositories.map((entry) => entry.pmRoutingToken)).toEqual([
			'component-1',
			'component-2',
			undefined,
		]);
	});

	it('rejects two repositories claiming the same routing token, naming the token', () => {
		expect(() =>
			ProjectRecordSchema.parse({
				...shared,
				repositories: [
					{ repo: 'acme/one', pmRoutingToken: 'component-1' },
					{ repo: 'acme/two', pmRoutingToken: 'component-1' },
				],
			}),
		).toThrow(/pmRoutingToken 'component-1' is claimed by both 'acme\/one' and 'acme\/two'/);
	});

	it('reports the duplicate at the second claimant’s own path', () => {
		const result = ProjectRecordSchema.safeParse({
			...shared,
			repositories: [
				{ repo: 'acme/one', pmRoutingToken: 'dupe' },
				{ repo: 'acme/two', pmRoutingToken: 'dupe' },
			],
		});
		expect(result.success).toBe(false);
		expect(result.error?.issues.map((issue) => issue.path)).toEqual([
			['repositories', 1, 'pmRoutingToken'],
		]);
	});

	it('rejects an empty routing token rather than treating it as absent', () => {
		expect(() =>
			ProjectRecordSchema.parse({
				...shared,
				repositories: [{ repo: 'acme/one', pmRoutingToken: '' }],
			}),
		).toThrow();
	});

	// Issue #1066: merge automation is per repository. The pre-#1066 project-wide key is
	// adopted onto every entry stating none, never silently stripped.
	describe('merge automation (issue #1066)', () => {
		it('accepts a per-repository autoMerge, independently per entry', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				repositories: [{ repo: 'acme/one', autoMerge: true }, { repo: 'acme/two' }],
			});
			expect(record.repositories.map((entry) => entry.autoMerge)).toEqual([true, undefined]);
		});

		it('adopts a legacy project-wide true onto every entry and drops the old key', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { respondToReview: { autoMerge: true, skipOnMinors: false } },
				repositories: [{ repo: 'acme/one' }, { repo: 'acme/two' }],
			});
			expect(record.repositories.map((entry) => entry.autoMerge)).toEqual([true, true]);
			expect(record.pipeline?.respondToReview).toEqual({ skipOnMinors: false });
		});

		it('adopts a legacy project-wide false onto every entry', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { respondToReview: { autoMerge: false } },
				repositories: [{ repo: 'acme/one' }, { repo: 'acme/two' }],
			});
			expect(record.repositories.map((entry) => entry.autoMerge)).toEqual([false, false]);
		});

		it("keeps an entry's own value over the legacy one", () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { respondToReview: { autoMerge: true } },
				repositories: [{ repo: 'acme/one', autoMerge: false }, { repo: 'acme/two' }],
			});
			expect(record.repositories.map((entry) => entry.autoMerge)).toEqual([false, true]);
		});

		it('leaves the entries untouched without a legacy key', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { respondToReview: { skipOnMinors: true } },
				repositories: [{ repo: 'acme/one' }],
			});
			expect(record.repositories[0]).not.toHaveProperty('autoMerge');
		});

		it('reports a non-boolean legacy value on the entry rather than dropping it', () => {
			const result = ProjectRecordSchema.safeParse({
				...shared,
				pipeline: { respondToReview: { autoMerge: 'yes' } },
				repositories: [{ repo: 'acme/one' }],
			});
			expect(result.success).toBe(false);
			expect(result.error?.issues.map((issue) => issue.path)).toEqual([
				['repositories', 0, 'autoMerge'],
			]);
		});
	});

	// Issue #1109: Review's check policy and wait are per repository. The pre-#1109
	// project-wide keys are adopted onto every entry stating none, never silently stripped.
	describe('review check policy and wait (issue #1109)', () => {
		it('accepts a per-repository policy and wait, independently per entry', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				repositories: [
					{ repo: 'acme/mobile', reviewChecks: 'if-present' },
					{ repo: 'acme/platform', reviewChecks: 'required', reviewChecksWaitMinutes: 30 },
				],
			});
			expect(record.repositories.map((entry) => entry.reviewChecks)).toEqual([
				'if-present',
				'required',
			]);
			expect(record.repositories.map((entry) => entry.reviewChecksWaitMinutes)).toEqual([
				undefined,
				30,
			]);
		});

		it('rejects an unsupported policy', () => {
			expect(
				ProjectRecordSchema.safeParse({
					...shared,
					repositories: [{ repo: 'acme/one', reviewChecks: 'always' }],
				}).success,
			).toBe(false);
		});

		it.each([1, 15, 120])('accepts a check wait of %i minutes', (reviewChecksWaitMinutes) => {
			const record = ProjectRecordSchema.parse({
				...shared,
				repositories: [{ repo: 'acme/one', reviewChecksWaitMinutes }],
			});
			expect(record.repositories[0]?.reviewChecksWaitMinutes).toBe(reviewChecksWaitMinutes);
		});

		it.each([0, -1, 121, 1.5])('rejects a check wait of %d minutes', (reviewChecksWaitMinutes) => {
			expect(
				ProjectRecordSchema.safeParse({
					...shared,
					repositories: [{ repo: 'acme/one', reviewChecksWaitMinutes }],
				}).success,
			).toBe(false);
		});

		it('adopts a legacy policy and wait onto every entry and drops the old keys', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { review: { enabled: true, checks: 'if-present', checksWaitMinutes: 20 } },
				repositories: [{ repo: 'acme/one' }, { repo: 'acme/two' }],
			});
			expect(record.repositories.map((entry) => entry.reviewChecks)).toEqual([
				'if-present',
				'if-present',
			]);
			expect(record.repositories.map((entry) => entry.reviewChecksWaitMinutes)).toEqual([20, 20]);
			expect(record.pipeline?.review).toEqual({ enabled: true });
		});

		it("keeps an entry's own values over the legacy ones", () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { review: { checks: 'if-present', checksWaitMinutes: 20 } },
				repositories: [
					{ repo: 'acme/one', reviewChecks: 'required', reviewChecksWaitMinutes: 5 },
					{ repo: 'acme/two' },
				],
			});
			expect(record.repositories.map((entry) => entry.reviewChecks)).toEqual([
				'required',
				'if-present',
			]);
			expect(record.repositories.map((entry) => entry.reviewChecksWaitMinutes)).toEqual([5, 20]);
		});

		it('adopts the two legacy keys independently', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { review: { checksWaitMinutes: 25 } },
				repositories: [{ repo: 'acme/one', reviewChecks: 'if-present' }],
			});
			expect(record.repositories[0]).toMatchObject({
				reviewChecks: 'if-present',
				reviewChecksWaitMinutes: 25,
			});
			expect(record.pipeline?.review).toEqual({});
		});

		it('leaves the entries untouched without a legacy key', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				pipeline: { review: { enabled: true } },
				repositories: [{ repo: 'acme/one' }],
			});
			expect(record.repositories[0]).not.toHaveProperty('reviewChecks');
			expect(record.repositories[0]).not.toHaveProperty('reviewChecksWaitMinutes');
		});

		it('reports an invalid legacy value on the entry rather than dropping it', () => {
			const result = ProjectRecordSchema.safeParse({
				...shared,
				pipeline: { review: { checks: 'always' } },
				repositories: [{ repo: 'acme/one' }],
			});
			expect(result.success).toBe(false);
			expect(result.error?.issues.map((issue) => issue.path)).toEqual([
				['repositories', 0, 'reviewChecks'],
			]);
		});
	});

	// Issue #1185: the WIP limit is per repository, optional, and a positive integer.
	describe('WIP limit (issue #1185)', () => {
		it('is optional, and kept absent when unstated', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				repositories: [{ repo: 'acme/one' }, { repo: 'acme/two', wipLimit: 3 }],
			});
			expect(record.repositories.map((entry) => entry.wipLimit)).toEqual([undefined, 3]);
		});

		it.each([0, -1, 1.5])('rejects a WIP limit of %d', (wipLimit) => {
			expect(
				ProjectRecordSchema.safeParse({
					...shared,
					repositories: [{ repo: 'acme/one', wipLimit }],
				}).success,
			).toBe(false);
		});
	});

	// Issue #1241: a repository names its branches by a validated pattern; unset keeps
	// the legacy prefix, which no migration touches.
	describe('branch name pattern (issue #1241)', () => {
		it('is optional, kept absent when unstated, and leaves the prefix in place', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				repositories: [
					{ repo: 'acme/one' },
					{ repo: 'acme/two', branchPattern: '{issue_key}/{friendly_name}' },
				],
			});
			expect(record.repositories.map((entry) => entry.branchPattern)).toEqual([
				undefined,
				'{issue_key}/{friendly_name}',
			]);
			expect(record.repositories.map((entry) => entry.branchPrefix)).toEqual([
				PROJECT_DEFAULTS.branchPrefix,
				PROJECT_DEFAULTS.branchPrefix,
			]);
		});

		it.each([
			'feature/{friendly_name}',
			'{issue_key}/{issue_key}',
			'{issue_key}/{slug}',
			'/{issue_key}',
		])('rejects the pattern %s', (branchPattern) => {
			const result = ProjectRecordSchema.safeParse({
				...shared,
				repositories: [{ repo: 'acme/one', branchPattern }],
			});
			expect(result.success).toBe(false);
			expect(result.error?.issues[0]?.path).toEqual(['repositories', 0, 'branchPattern']);
		});

		it('accepts a flat-key pattern, which the editor only warns about', () => {
			expect(
				ProjectRecordSchema.safeParse({
					...shared,
					repositories: [{ repo: 'acme/one', branchPattern: '{issue_key}' }],
				}).success,
			).toBe(true);
		});
	});

	// Issue #1242: a repository words its commit subjects by a validated pattern; unset
	// keeps today's conventional subject.
	describe('commit subject pattern (issue #1242)', () => {
		it('is optional and kept absent when unstated', () => {
			const record = ProjectRecordSchema.parse({
				...shared,
				repositories: [
					{ repo: 'acme/one' },
					{
						repo: 'acme/two',
						commitSubjectPattern: '{issue_key} {Subject}',
						commitSubjectMaxLength: 72,
					},
				],
			});
			expect(record.repositories.map((entry) => entry.commitSubjectPattern)).toEqual([
				undefined,
				'{issue_key} {Subject}',
			]);
			expect(record.repositories[0]).not.toHaveProperty('commitSubjectMaxLength');
		});

		it.each([
			'{issue_key}',
			'{issue_key} {summary}',
			'{issue_key}\n{subject}',
		])('rejects the pattern %j', (commitSubjectPattern) => {
			const result = ProjectRecordSchema.safeParse({
				...shared,
				repositories: [{ repo: 'acme/one', commitSubjectPattern }],
			});
			expect(result.success).toBe(false);
			expect(result.error?.issues[0]?.path).toEqual(['repositories', 0, 'commitSubjectPattern']);
		});

		it.each([0, 19, 201, 72.5])('rejects the length limit %s', (commitSubjectMaxLength) => {
			expect(
				ProjectRecordSchema.safeParse({
					...shared,
					repositories: [{ repo: 'acme/one', commitSubjectMaxLength }],
				}).success,
			).toBe(false);
		});
	});

	// The record carries the same cross-field credential checks the scoped config does —
	// neither reads a repository, so both refine through the same two functions.
	it('applies the same credential cross-field checks the scoped config does', () => {
		expect(() =>
			ProjectRecordSchema.parse({
				...shared,
				credentials: { ...shared.credentials, pm: { 'githb-projects': { apiToken: 'X' } } },
				repositories: [{ repo: 'SmartTechBrewery/swarm' }],
			}),
		).toThrow(/is not a PM provider id/);
	});

	// `scm` is the discriminator `requireProjectSCMProvider` resolves (issue #478).
	// Validated here at the config boundary rather than pattern-matched at the lookup
	// (ai/CODING_STANDARDS.md "Zod is the source of truth").
	describe('scm discriminator (issue #478)', () => {
		it('accepts every provider id the contract names', () => {
			for (const scm of SCM_TYPES) {
				// Each in its own repository shape — Azure DevOps addresses one by three segments.
				const repo = scm === 'azure-devops' ? 'org/project/repo' : 'owner/repo';
				expect(createMockProjectConfig({ scm, repo }).scm).toBe(scm);
			}
		});

		it('rejects a provider id that is not an ScmType', () => {
			expect(() => createMockProjectConfig({ scm: 'gitea' as never })).toThrow();
		});

		// Absence is the back-compat path: a config predating the field parses with the
		// key *absent* (not an explicit undefined), and resolves to the sole
		// runtime-ready provider.
		it('leaves the key absent when omitted', () => {
			const project = createMockProjectConfig();
			expect(project.scm).toBeUndefined();
			expect(Object.hasOwn(project, 'scm')).toBe(false);
		});
	});

	// `pm` carries the board mapping since issue #495, so it has no default: a
	// project with no PM block, or one naming a provider SWARM has no config member
	// for, is rejected rather than silently defaulted onto GitHub Projects.
	it('requires the pm block with its provider board mapping', () => {
		const base = {
			id: 'swarm',
			name: 'swarm',
			repo: 'SmartTechBrewery/swarm',
			repoRoot: '/Users/dev/swarm/swarm',
			credentials: { reviewer: 'B', webhookSecret: 'C' },
		};
		expect(() => ProjectConfigSchema.parse(base)).toThrow();
		// Present, but without the provider's own mapping.
		expect(() => ProjectConfigSchema.parse({ ...base, pm: { type: 'github-projects' } })).toThrow();
		// A `PMType` value whose provider has no config member yet (src/pm/types.ts).
		expect(() =>
			ProjectConfigSchema.parse({ ...base, pm: { type: 'jira', projectId: 'PROJ' } }),
		).toThrow();
	});

	// The union discriminates on `type`, so each member's own schema validates the
	// rest of the block — a GitHub Projects mapping is rejected on its own terms.
	it('validates the selected provider member of the pm union', () => {
		expect(() =>
			createMockProjectConfig({
				pm: { type: 'github-projects', projectId: 'PVT_x', statusFieldId: '', statusOptions: {} },
			}),
		).toThrow();
		expect(
			createMockProjectConfig({
				pm: {
					type: 'github-projects',
					projectId: 'PVT_x',
					statusFieldId: 'PVTSSF_y',
					statusOptions: { backlog: 'opt-1' },
					phaseLabels: { 'phase-0': 'phase-0' },
				},
			}).pm,
		).toEqual({
			type: 'github-projects',
			projectId: 'PVT_x',
			statusFieldId: 'PVTSSF_y',
			statusOptions: { backlog: 'opt-1' },
			phaseLabels: { 'phase-0': 'phase-0' },
		});
	});

	it('parses Linear mappings while rejecting missing or GitHub-only fields', () => {
		const linear = createMockLinearProjectConfig();
		expect(linear.pm).toMatchObject({ type: 'linear', teamId: expect.any(String) });

		expect(() =>
			ProjectConfigSchema.parse({
				...linear,
				pm: { type: 'linear', statusOptions: { backlog: 'state-1' } },
			}),
		).toThrow();
		expect(() =>
			ProjectConfigSchema.parse({
				...linear,
				pm: {
					type: 'linear',
					teamId: 'team-1',
					statusOptions: { backlog: 'state-1' },
					projectId: 'PVT_not-linear',
				},
			}),
		).toThrow();
	});

	it('parses Jira mappings while rejecting missing or foreign fields', () => {
		const jira = createMockJiraProjectConfig();
		expect(jira.pm).toMatchObject({
			type: 'jira',
			baseUrl: 'https://example.atlassian.net',
			projectKey: 'SWARM',
		});

		expect(() =>
			ProjectConfigSchema.parse({
				...jira,
				pm: { type: 'jira', projectKey: 'SWARM', statusOptions: { backlog: '10000' } },
			}),
		).toThrow();
		expect(() =>
			ProjectConfigSchema.parse({
				...jira,
				pm: {
					type: 'jira',
					baseUrl: 'https://example.atlassian.net',
					projectKey: 'SWARM',
					statusOptions: { backlog: '10000' },
					teamId: 'not-a-jira-field',
				},
			}),
		).toThrow();
	});

	it('parses Trello mappings while rejecting missing or foreign fields', () => {
		const trello = createMockTrelloProjectConfig();
		expect(trello.pm).toMatchObject({
			type: 'trello',
			boardId: expect.any(String),
			statusOptions: expect.objectContaining({ inProgress: expect.any(String) }),
		});

		expect(() =>
			ProjectConfigSchema.parse({
				...trello,
				pm: { type: 'trello', statusOptions: { backlog: 'list-1' } },
			}),
		).toThrow();
		expect(() =>
			ProjectConfigSchema.parse({
				...trello,
				// Cascade names Trello's mapping `lists`; the SWARM member keeps the neutral
				// `statusOptions` key, so the Cascade shape is rejected rather than ignored.
				pm: { type: 'trello', boardId: 'board-1', lists: { backlog: 'list-1' } },
			}),
		).toThrow();
	});

	it('requires a credentials block, and rejects an empty reference string', () => {
		expect(() => createMockProjectConfig({ credentials: undefined as never })).toThrow();
		expect(() =>
			createMockProjectConfig({
				credentials: { reviewer: 'B', webhookSecret: '' },
			}),
		).toThrow();
		expect(() =>
			createMockProjectConfig({
				credentials: { scm: { github: { reviewer: '' } } },
			}),
		).toThrow();
	});

	it('strips a legacy implementer credential reference rather than rejecting it (issue #396)', () => {
		const project = createMockProjectConfig({
			credentials: {
				implementer: 'SCM_TOKEN_IMPLEMENTER',
				reviewer: 'B',
				webhookSecret: 'C',
			} as never,
		});
		expect('implementer' in project.credentials).toBe(false);
		expect(project.credentials.reviewer).toBe('B');
	});

	// Issue #628: the SCM references are per provider, and a pre-#628 config is adopted
	// onto that shape on parse so nothing has to be re-entered by hand. The manifest-facing
	// half of the validation (role names) lives in `pm-credentials.test.ts`-style suites
	// that register real manifests; this file registers none, so only the registry-free
	// rules are asserted here.
	describe('credentials.scm', () => {
		it('accepts a per-provider reference map, keeping each provider separate', () => {
			const project = createMockProjectConfig({
				scm: 'gitlab',
				credentials: {
					scm: {
						github: { reviewer: 'GH_REVIEWER', webhookSecret: 'GH_HOOK' },
						gitlab: { reviewer: 'GL_REVIEWER', webhookSecret: 'GL_HOOK' },
					},
					pm: { 'github-projects': { apiToken: 'PM_GITHUB_PROJECTS_TOKEN' } },
				},
			});

			expect(project.credentials.scm?.github?.reviewer).toBe('GH_REVIEWER');
			expect(project.credentials.scm?.gitlab?.reviewer).toBe('GL_REVIEWER');
		});

		it('adopts a legacy shared pair under the provider the project runs on', () => {
			const project = createMockProjectConfig({
				scm: 'bitbucket',
				credentials: { reviewer: 'REV_KEY', webhookSecret: 'HOOK_KEY' },
			});

			expect(project.credentials.scm).toEqual({
				bitbucket: { reviewer: 'REV_KEY', webhookSecret: 'HOOK_KEY' },
			});
			// The legacy keys stay in place beside it — phase 1's Source Control tab reads them.
			expect(project.credentials.reviewer).toBe('REV_KEY');
		});

		it('rejects a key that is not an SCM provider id, naming the ids', () => {
			expect(() =>
				createMockProjectConfig({
					credentials: { scm: { githbu: { reviewer: 'TYPO_KEY' } } },
				}),
			).toThrow(/'githbu' is not an SCM provider id/);
		});

		/**
		 * Presence is a *resolution-time* rule, not a schema rule (see
		 * `validateScmCredentialReferences`): the dashboard's Source Control tab persists a
		 * provider switch on its own, so "selected but not yet configured" is a state one
		 * click legitimately creates. Rejecting it here would leave an operator with a config
		 * file `swarm config apply` refuses for a state the dashboard just made. This test is
		 * what keeps a parse-time presence check from being reintroduced.
		 */
		it('parses a project whose active provider has no references at all', () => {
			const project = createMockProjectConfig({
				scm: 'gitlab',
				credentials: {
					scm: { github: { reviewer: 'GH_REVIEWER' } },
					pm: { 'github-projects': { apiToken: 'PM_GITHUB_PROJECTS_TOKEN' } },
				},
			});

			expect(project.credentials.scm?.gitlab).toBeUndefined();
		});
	});

	// Issue #631: the PM references are per provider too, and a pre-#631 flat role map is
	// nested under `pm.type` on parse. Same split as `credentials.scm` above — this file
	// registers no manifest, so only the registry-free rules are asserted here, and the
	// role-name/presence halves live in `pm-credentials.test.ts`.
	describe('credentials.pm', () => {
		it('accepts a per-provider reference map, keeping each provider separate', () => {
			const project = createMockProjectConfig({
				credentials: {
					pm: {
						'github-projects': { apiToken: 'PM_GITHUB_PROJECTS_TOKEN' },
						jira: { email: 'JIRA_EMAIL', apiToken: 'JIRA_API_TOKEN' },
					},
				},
			});

			// The collision this shape exists to remove: one `apiToken` per provider.
			expect(project.credentials.pm?.['github-projects']?.apiToken).toBe(
				'PM_GITHUB_PROJECTS_TOKEN',
			);
			expect(project.credentials.pm?.jira?.apiToken).toBe('JIRA_API_TOKEN');
		});

		it('nests a legacy flat role map under the provider the project runs on', () => {
			const project = createMockProjectConfig({
				credentials: { pm: { apiToken: 'PM_GITHUB_PROJECTS_TOKEN' } } as never,
			});

			expect(project.credentials.pm).toEqual({
				'github-projects': { apiToken: 'PM_GITHUB_PROJECTS_TOKEN' },
			});
		});

		it('rejects a key that is not a PM provider id, naming the ids', () => {
			expect(() =>
				createMockProjectConfig({
					credentials: { pm: { jiar: { apiToken: 'TYPO_KEY' } } },
				}),
			).toThrow(/'jiar' is not a PM provider id/);
		});
	});

	it('omits agents entirely by default (every phase keeps its coded default)', () => {
		const project = createMockProjectConfig();
		expect(project.agents).toBeUndefined();
	});

	it('accepts a per-phase agent CLI/model override (normalizing legacy antigravity strings)', () => {
		const project = createMockProjectConfig({
			agents: {
				planning: { cli: 'claude', model: 'sonnet' },
				implementation: { cli: 'antigravity', model: 'gemini-helium-high' },
				review: { cli: 'codex', model: 'gpt-5.6-sol' },
			},
		});
		// Each single selection is also mirrored into a one-element `targets` list
		// (issue #342); the top-level fields stay the highest-priority target.
		expect(project.agents).toEqual({
			planning: { cli: 'claude', model: 'sonnet', targets: [{ cli: 'claude', model: 'sonnet' }] },
			// The combined antigravity slug migrates losslessly to logical model +
			// reasoning (issue #180).
			implementation: {
				cli: 'antigravity',
				model: 'gemini-helium',
				reasoning: 'high',
				targets: [{ cli: 'antigravity', model: 'gemini-helium', reasoning: 'high' }],
			},
			review: {
				cli: 'codex',
				model: 'gpt-5.6-sol',
				targets: [{ cli: 'codex', model: 'gpt-5.6-sol' }],
			},
		});
	});

	it('accepts every live antigravity model via the normal cli/model/reasoning path', () => {
		for (const model of ['gemini-4-hydrogen', 'gemini-helium']) {
			const project = createMockProjectConfig({
				agents: { planning: { cli: 'antigravity', model, reasoning: 'xhigh' } },
			});
			expect(project.agents?.planning).toEqual({
				cli: 'antigravity',
				model,
				reasoning: 'xhigh',
				targets: [{ cli: 'antigravity', model, reasoning: 'xhigh' }],
			});
		}
	});

	it('keeps a config stored on a retired antigravity model loading, on its replacement', () => {
		// `gemini-3.5-flash` was SWARM's coded default when agy withdrew it (issue
		// #892), and `gemini-3.6-flash` was when agy 1.6.1 withdrew the whole earlier
		// catalog (issue #1486). Rejecting the stored value would take the whole
		// project config — and the dashboard's Agent Configuration with it — down.
		const cases: [stored: string, reasoning?: string][] = [
			['gemini-3.5-flash'],
			['gemini-3.5-flash-high', 'high'],
			['Gemini 3.5 Flash (High)', 'high'],
			['gemini-3.6-flash'],
			['gemini-3.8-flash-low', 'low'],
			['Gemini 3.1 Pro (Low)', 'low'],
			// Fixed-variant models carried no level, so they land on the default.
			['claude-sonnet-4.6'],
			['claude-opus-4-6-thinking'],
			['GPT-OSS 120B (Medium)'],
		];
		for (const [stored, reasoning] of cases) {
			const project = createMockProjectConfig({
				agents: { planning: { cli: 'antigravity', model: stored } },
			});
			// Only the combined strings carried a level; a bare id keeps none, so it
			// lands on the replacement's own default.
			const expected = {
				cli: 'antigravity',
				model: 'gemini-4-hydrogen',
				...(reasoning ? { reasoning } : {}),
			};
			expect(project.agents?.planning, stored).toEqual({ ...expected, targets: [expected] });
		}
	});

	it('carries a stored level from a retired model onto the replacement', () => {
		const project = createMockProjectConfig({
			agents: { planning: { cli: 'antigravity', model: 'gemini-3.1-pro', reasoning: 'high' } },
		});
		expect(project.agents?.planning).toMatchObject({
			cli: 'antigravity',
			model: 'gemini-4-hydrogen',
			reasoning: 'high',
		});
	});

	it('pins antigravity on a stored target that names one of its models but no cli', () => {
		// A phase may store `model` without `cli` (every pre-`targets` config could).
		// The coded default CLI is claude for every phase, so leaving it unset used to
		// dispatch `claude --model <an antigravity model>` — for a retired value, the
		// very string the retirement exists to keep out of a launch, with no
		// substitution warning. Only antigravity has these ids, so the CLI is pinned.
		const cases: [stored: string, model: string, reasoning?: string][] = [
			['gemini-3.5-flash', 'gemini-4-hydrogen'],
			['gemini-3.5-flash-high', 'gemini-4-hydrogen', 'high'],
			['Gemini 3.5 Flash (Medium)', 'gemini-4-hydrogen', 'medium'],
			['claude-sonnet-4-6', 'gemini-4-hydrogen'],
			// A live value takes the same pin — the misroute was never specific to a
			// retired model, only most damaging there.
			['gemini-helium', 'gemini-helium'],
			['gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'low'],
		];
		for (const [stored, model, reasoning] of cases) {
			const project = createMockProjectConfig({
				agents: { planning: { model: stored } },
			});
			const expected = { cli: 'antigravity', model, ...(reasoning ? { reasoning } : {}) };
			expect(project.agents?.planning).toEqual({ ...expected, targets: [expected] });
		}
	});

	it('resolves a cli-less retired value into an antigravity launch, never a claude one', () => {
		// The far end of the path: parse the stored phase config, then resolve the
		// launch from the mirror dispatch reads (`agentOverrideFor`,
		// `src/worker/consumer.ts`). Without the pin, `cli` stayed undefined and every
		// phase's coded default — `claude` — took the withdrawn string to `--model`.
		for (const stored of ['gemini-3.5-flash', 'gemini-3.5-flash-high', 'Gemini 3.5 Flash (High)']) {
			const planning = createMockProjectConfig({ agents: { planning: { model: stored } } }).agents
				?.planning;
			// The coded default every phase applies to a target that names no CLI.
			const cli = planning?.cli ?? 'claude';
			expect(cli).toBe('antigravity');
			const launch = resolveModelLaunch(cli, planning?.model, planning?.reasoning);
			expect(launch.model).not.toMatch(/^gemini-3\./);
			expect(ANTIGRAVITY_MODEL_SLUGS).toContain(launch.model);
			// The substitution already happened on parse, so the launch itself sees a
			// live model and reports none — the same as for a target that names `cli`.
			expect(launch.retiredModel).toBeUndefined();
		}
	});

	it('leaves a cli-less claude model on the phase’s coded default CLI', () => {
		// The pin above keys on the model catalog, so a claude alias must still read as
		// "no cli named" — the phase's own default applies, exactly as before.
		const project = createMockProjectConfig({ agents: { planning: { model: 'sonnet' } } });
		expect(project.agents?.planning).toEqual({
			model: 'sonnet',
			targets: [{ model: 'sonnet' }],
		});
	});

	it('keeps a per-CLI default stored on a retired antigravity model loading', () => {
		// `AgentDefaultsSchema` stores the string as-is, so this one is accepted by
		// `isKnownModel` rather than migrated on parse; the launch migrates it.
		for (const stored of ['gemini-3.5-flash', 'gemini-3.6-flash', 'gpt-oss-120b']) {
			const project = createMockProjectConfig({
				agents: { defaults: { antigravity: stored } },
			});
			expect(project.agents?.defaults).toEqual({ antigravity: stored });
			const launch = resolveModelLaunch('antigravity', stored, undefined);
			expect(launch).toEqual({
				model: 'gemini-4-hydrogen-medium',
				providerArgs: [],
				retiredModel: stored,
			});
		}
	});

	it('accepts the new GPT-6 codex model at its full range, ultra included', () => {
		const project = createMockProjectConfig({
			agents: { planning: { cli: 'codex', model: 'gpt-6-astra', reasoning: 'ultra' } },
		});
		expect(project.agents?.planning).toEqual({
			cli: 'codex',
			model: 'gpt-6-astra',
			reasoning: 'ultra',
			targets: [{ cli: 'codex', model: 'gpt-6-astra', reasoning: 'ultra' }],
		});
	});

	it('rejects ultra on a model that does not accept it (issue #893)', () => {
		// `ultra` is a codex level, and not one every codex model has: GPT-5.5 tops
		// out at xhigh and claude's `--effort` has no such value at all.
		expect(() =>
			createMockProjectConfig({
				agents: { planning: { cli: 'codex', model: 'gpt-5.5', reasoning: 'ultra' } },
			}),
		).toThrow(/reasoning/);
		expect(() =>
			createMockProjectConfig({
				agents: { planning: { cli: 'codex', model: 'gpt-5.6-luna', reasoning: 'ultra' } },
			}),
		).toThrow(/reasoning/);
		expect(() =>
			createMockProjectConfig({
				agents: { planning: { cli: 'claude', model: 'opus', reasoning: 'ultra' } },
			}),
		).toThrow(/reasoning/);
	});

	it('keeps a config stored on a retired codex model loading, on its replacement', () => {
		// GPT-5.4 and its mini were retired 2026-08-31 and the API now 400s on both
		// (issue #893). Rejecting the stored value would take the whole project config
		// — and the dashboard's Agent Configuration with it — down.
		for (const stored of ['gpt-5.4', 'gpt-5.4-mini']) {
			const project = createMockProjectConfig({
				agents: { planning: { cli: 'codex', model: stored, reasoning: 'high' } },
			});
			// The stored level rides along: GPT-5.5 accepts every level either retired
			// model did, so nothing has to be re-derived or dropped.
			expect(project.agents?.planning).toEqual({
				cli: 'codex',
				model: 'gpt-5.5',
				reasoning: 'high',
				targets: [{ cli: 'codex', model: 'gpt-5.5', reasoning: 'high' }],
			});
		}
	});

	it('pins codex on a stored target that names a retired codex model but no cli', () => {
		// Same defect as the antigravity pin above: the coded default CLI is claude
		// for every phase, so an unpinned target both skipped the migration and took
		// the withdrawn id to `claude --model gpt-5.4`.
		for (const stored of ['gpt-5.4', 'gpt-5.4-mini']) {
			const planning = createMockProjectConfig({ agents: { planning: { model: stored } } }).agents
				?.planning;
			expect(planning).toEqual({
				cli: 'codex',
				model: 'gpt-5.5',
				targets: [{ cli: 'codex', model: 'gpt-5.5' }],
			});
			// The far end of the path: the launch resolved from the mirror dispatch
			// reads runs on a live model, and the substitution already happened on parse.
			const launch = resolveModelLaunch(planning?.cli ?? 'claude', planning?.model, undefined);
			expect(launch.model).toBe('gpt-5.5');
			expect(launch.retiredModel).toBeUndefined();
		}
	});

	it('keeps a per-CLI default stored on a retired codex model loading', () => {
		// `AgentDefaultsSchema` stores the string as-is, so `isKnownModel` has to
		// accept it; `resolveModelLaunch` is what migrates it.
		const project = createMockProjectConfig({ agents: { defaults: { codex: 'gpt-5.4-mini' } } });
		expect(project.agents?.defaults).toEqual({ codex: 'gpt-5.4-mini' });
		expect(resolveModelLaunch('codex', 'gpt-5.4-mini', 'high')).toEqual({
			model: 'gpt-5.5',
			providerArgs: ['-c', 'model_reasoning_effort="high"'],
			retiredModel: 'gpt-5.4-mini',
		});
	});

	it('accepts an explicit per-phase reasoning level supported by the model', () => {
		const project = createMockProjectConfig({
			agents: { planning: { cli: 'claude', model: 'sonnet', reasoning: 'high' } },
		});
		expect(project.agents?.planning).toEqual({
			cli: 'claude',
			model: 'sonnet',
			reasoning: 'high',
			targets: [{ cli: 'claude', model: 'sonnet', reasoning: 'high' }],
		});
	});

	it('rejects a reasoning level the selected model does not support', () => {
		// Antigravity models stop at xhigh — max is invalid.
		expect(() =>
			createMockProjectConfig({
				agents: { planning: { cli: 'antigravity', model: 'gemini-4-hydrogen', reasoning: 'max' } },
			}),
		).toThrow(/reasoning/);
	});

	it('rejects a reasoning level on a model with no choices', () => {
		expect(() =>
			createMockProjectConfig({
				agents: { planning: { cli: 'claude', model: 'haiku', reasoning: 'high' } },
			}),
		).toThrow(/reasoning/);
	});

	it('rejects an unknown cli value in an agent override', () => {
		expect(() =>
			createMockProjectConfig({ agents: { planning: { cli: 'gpt' as never } } }),
		).toThrow();
	});

	it('rejects a model not in the known list for its cli', () => {
		expect(() =>
			createMockProjectConfig({ agents: { planning: { cli: 'claude', model: 'nonsense' } } }),
		).toThrow(/known models/);
	});

	it("rejects a claude alias passed under cli: 'antigravity' (and vice versa)", () => {
		expect(() =>
			createMockProjectConfig({ agents: { planning: { cli: 'antigravity', model: 'sonnet' } } }),
		).toThrow();
		expect(() =>
			createMockProjectConfig({
				agents: { review: { cli: 'claude', model: 'Gemini 3.6 Flash (High)' } },
			}),
		).toThrow();
	});

	it("rejects a codex model under cli: 'claude' and a claude alias under cli: 'codex'", () => {
		expect(() =>
			createMockProjectConfig({ agents: { planning: { cli: 'claude', model: 'gpt-5.6-sol' } } }),
		).toThrow();
		expect(() =>
			createMockProjectConfig({ agents: { planning: { cli: 'codex', model: 'sonnet' } } }),
		).toThrow();
	});

	it('checks a model against the combined list when cli is omitted', () => {
		expect(() =>
			createMockProjectConfig({ agents: { planning: { model: 'sonnet' } } }),
		).not.toThrow();
		expect(() =>
			createMockProjectConfig({
				agents: { planning: { model: 'Gemini 3.6 Flash (High)' } },
			}),
		).not.toThrow();
		expect(() =>
			createMockProjectConfig({ agents: { planning: { model: 'gpt-5.6-sol' } } }),
		).not.toThrow();
		expect(() =>
			createMockProjectConfig({ agents: { planning: { model: 'nonsense' } } }),
		).toThrow();
	});

	it('omits pipeline entirely by default', () => {
		const project = createMockProjectConfig();
		expect(project.pipeline).toBeUndefined();
	});

	it('accepts a Planning autoAdvance override', () => {
		const project = createMockProjectConfig({
			pipeline: { planning: { autoAdvance: true } },
		});
		expect(project.pipeline).toEqual({
			planning: { autoAdvance: true },
		});
	});

	// Issue #1066 moved merge automation onto each repository entry; the pipeline block
	// no longer carries it (`ProjectRecordSchema` adopts a legacy one before this runs).
	it('no longer carries a project-wide respond-to-review autoMerge', () => {
		expect(PipelineConfigSchema.parse({ respondToReview: { autoMerge: true } })).toEqual({
			respondToReview: {},
		});
	});

	it('accepts the default-on skip-minors Respond-to-review override', () => {
		expect(PipelineConfigSchema.parse({ respondToReview: { skipOnMinors: true } })).toMatchObject({
			respondToReview: { skipOnMinors: true },
		});
	});

	// Issue #1109 moved Review's check policy and wait onto each repository entry; the
	// pipeline block no longer carries them (`ProjectRecordSchema` adopts legacy ones first).
	it('no longer carries a project-wide review checks policy or wait', () => {
		expect(
			PipelineConfigSchema.parse({
				review: { enabled: true, checks: 'if-present', checksWaitMinutes: 20 },
			}),
		).toEqual({ review: { enabled: true } });
	});

	it('limits per-phase timeouts to five through ninety minutes (issue #1259)', () => {
		expect(() => AgentConfigSchema.parse({ timeoutMs: 5 * 60 * 1000 })).not.toThrow();
		expect(() => AgentConfigSchema.parse({ timeoutMs: 60 * 60 * 1000 })).not.toThrow();
		expect(() => AgentConfigSchema.parse({ timeoutMs: 90 * 60 * 1000 })).not.toThrow();
		expect(() => AgentConfigSchema.parse({ timeoutMs: 5 * 60 * 1000 - 1 })).toThrow();
		expect(() => AgentConfigSchema.parse({ timeoutMs: 90 * 60 * 1000 + 1 })).toThrow();
	});

	describe('custom prompt (issue #135)', () => {
		it('leaves prompt unset when omitted', () => {
			expect(AgentConfigSchema.parse({}).prompt).toBeUndefined();
		});

		it('trims a custom prompt on parse', () => {
			expect(AgentConfigSchema.parse({ prompt: '  follow house style  ' }).prompt).toBe(
				'follow house style',
			);
		});

		it('normalizes a whitespace-only prompt to unset (not stored as an override)', () => {
			expect(AgentConfigSchema.parse({ prompt: '   \n\t ' }).prompt).toBeUndefined();
			expect(AgentConfigSchema.parse({ prompt: '' }).prompt).toBeUndefined();
		});

		it('accepts a prompt at the maximum length and rejects one over it', () => {
			expect(() =>
				AgentConfigSchema.parse({ prompt: 'a'.repeat(CUSTOM_PROMPT_MAX_LENGTH) }),
			).not.toThrow();
			expect(() =>
				AgentConfigSchema.parse({ prompt: 'a'.repeat(CUSTOM_PROMPT_MAX_LENGTH + 1) }),
			).toThrow(/at most/);
		});

		it('measures the bound against the trimmed value', () => {
			// Over the bound only counting whitespace — trims to the max, so it passes.
			const padded = `${'a'.repeat(CUSTOM_PROMPT_MAX_LENGTH)}${'  '.repeat(50)}`;
			expect(() => AgentConfigSchema.parse({ prompt: padded })).not.toThrow();
		});
	});

	// Issue #1321 removed both fields (#1277, #1288): a configuration saved under
	// v1.6.0 with them set must keep loading, and the values are dropped, not kept.
	describe('the retired pullRequestDescription and reviewReport fields', () => {
		it('accepts a phase that still stores them, and drops both', () => {
			const agent = AgentConfigSchema.parse({
				prompt: 'Write the review report in Polish.',
				pullRequestDescription: '## Zmiany\n<lista>',
				reviewReport: '## Zakres\n\n{summary}',
			});
			expect(agent).toEqual({ prompt: 'Write the review report in Polish.' });
		});

		it('loads a whole v1.6.0 project configuration with both set', () => {
			const project = ProjectConfigSchema.parse({
				...createMockProjectConfig(),
				agents: {
					implementation: { pullRequestDescription: 'a'.repeat(20_000) },
					review: { reviewReport: '> {pass} · `{verdict}`', prompt: 'Po polsku.' },
				},
			});
			expect(project.agents?.implementation).not.toHaveProperty('pullRequestDescription');
			expect(project.agents?.review).toEqual({ prompt: 'Po polsku.' });
		});
	});

	it('omits worktreeRetention entirely by default', () => {
		const project = createMockProjectConfig();
		expect(project.worktreeRetention).toBeUndefined();
	});

	it('applies defaults to worktreeRetention.maxWorktrees when the block is present but field is omitted', () => {
		const project = createMockProjectConfig({
			worktreeRetention: {} as unknown as WorktreeRetentionConfig,
		});
		expect(project.worktreeRetention).toEqual({
			maxWorktrees: PROJECT_DEFAULTS.maxWorktrees,
			abandonedAfterDays: PROJECT_DEFAULTS.abandonedAfterDays,
		});
	});

	it('accepts a valid worktreeRetention config', () => {
		const project = createMockProjectConfig({
			worktreeRetention: { maxWorktrees: 5 },
		});
		expect(project.worktreeRetention?.maxWorktrees).toBe(5);
		// A config predating the abandoned sweep (issue #951) still parses, and picks
		// up the new threshold's default rather than needing a migration.
		expect(project.worktreeRetention?.abandonedAfterDays).toBe(PROJECT_DEFAULTS.abandonedAfterDays);
	});

	it('rejects a non-positive or non-integer abandonedAfterDays', () => {
		for (const abandonedAfterDays of [0, -3, 5.5]) {
			expect(() =>
				createMockProjectConfig({
					worktreeRetention: { abandonedAfterDays },
				}),
			).toThrow();
		}
	});

	it('rejects a non-positive or non-integer maxWorktrees', () => {
		expect(() =>
			createMockProjectConfig({
				worktreeRetention: { maxWorktrees: 0 },
			}),
		).toThrow();

		expect(() =>
			createMockProjectConfig({
				worktreeRetention: { maxWorktrees: -3 },
			}),
		).toThrow();

		expect(() =>
			createMockProjectConfig({
				worktreeRetention: { maxWorktrees: 5.5 },
			}),
		).toThrow();
	});
});

describe('AgentConfigSchema targets (issue #342)', () => {
	it('keeps an ordered target list and mirrors the highest-priority one', () => {
		const agent = AgentConfigSchema.parse({
			targets: [
				{ cli: 'claude', model: 'sonnet', reasoning: 'high' },
				{ cli: 'codex', model: 'gpt-5.6-terra' },
			],
		});
		expect(agent.targets).toEqual([
			{ cli: 'claude', model: 'sonnet', reasoning: 'high' },
			{ cli: 'codex', model: 'gpt-5.6-terra' },
		]);
		expect(agent).toMatchObject({ cli: 'claude', model: 'sonnet', reasoning: 'high' });
	});

	it('folds a legacy single-selection config into a one-element list', () => {
		const agent = AgentConfigSchema.parse({ cli: 'claude', model: 'sonnet' });
		expect(agent.targets).toEqual([{ cli: 'claude', model: 'sonnet' }]);
		// The mirror is what every pre-#342 reader (the worker, the dashboard) uses.
		expect(agent).toMatchObject({ cli: 'claude', model: 'sonnet' });
	});

	it('migrates a legacy antigravity combined string into its sole target', () => {
		const agent = AgentConfigSchema.parse({
			cli: 'antigravity',
			model: 'Gemini 3.6 Flash (High)',
		});
		// 3.6 Flash is itself retired (issue #1486), so both hops compose.
		expect(agent.targets).toEqual([
			{ cli: 'antigravity', model: 'gemini-4-hydrogen', reasoning: 'high' },
		]);
		expect(agent).toMatchObject({
			cli: 'antigravity',
			model: 'gemini-4-hydrogen',
			reasoning: 'high',
		});
	});

	it('rewrites a stale mirror from the highest-priority target', () => {
		const agent = AgentConfigSchema.parse({
			cli: 'codex',
			model: 'gpt-5.5',
			reasoning: 'high',
			targets: [{ cli: 'claude' }],
		});
		expect(agent.cli).toBe('claude');
		expect(agent.model).toBeUndefined();
		expect(agent.reasoning).toBeUndefined();
	});

	it('rejects two targets naming the same cli', () => {
		expect(() =>
			AgentConfigSchema.parse({ targets: [{ cli: 'claude' }, { cli: 'claude', model: 'opus' }] }),
		).toThrow(/same cli twice/);
	});

	it('validates every target, not just the highest-priority one', () => {
		expect(() =>
			AgentConfigSchema.parse({ targets: [{ cli: 'claude' }, { cli: 'codex', model: 'opus' }] }),
		).toThrow(/known models/);
		expect(() =>
			AgentConfigSchema.parse({
				targets: [
					{ cli: 'claude', model: 'sonnet' },
					{ cli: 'antigravity', reasoning: 'high' },
				],
			}),
		).toThrow(/reasoning/);
	});

	it('leaves a selection-free override on the coded defaults', () => {
		// No cli/model/reasoning anywhere — no list to build and nothing to mirror.
		expect(AgentConfigSchema.parse({})).toEqual({});
		expect(AgentConfigSchema.parse({ targets: [] })).toEqual({});
		// timeoutMs and prompt stay phase-level: they bound the run whichever target wins.
		const agent = AgentConfigSchema.parse({ timeoutMs: 10 * 60 * 1000, prompt: '  house style ' });
		expect(agent).toEqual({ timeoutMs: 10 * 60 * 1000, prompt: 'house style' });
	});

	it('clears stale top-level fields when targets is explicitly empty', () => {
		// A user can clear configured target/mirror fields by specifying targets: []
		// even if legacy top-level fields are present in the input.
		expect(
			AgentConfigSchema.parse({
				cli: 'claude',
				model: 'sonnet',
				reasoning: 'high',
				targets: [],
			}),
		).toEqual({});
	});

	it('continues to fold legacy fields into one target when targets is absent', () => {
		// Absent targets means legacy input should be folded.
		const agent = AgentConfigSchema.parse({
			cli: 'claude',
			model: 'sonnet',
		});
		expect(agent).toEqual({
			cli: 'claude',
			model: 'sonnet',
			targets: [{ cli: 'claude', model: 'sonnet' }],
		});
	});

	it('keeps targets optional on the inferred type (existing literals still compile)', () => {
		// The dashboard builds `AgentConfig` literals with the mirror fields only
		// (`cleanAgentConfig`, dashboard/src/routes/projects/$projectId.tsx) — adding
		// `targets` must not force the key onto them.
		const legacyLiteral = { cli: 'claude', model: 'sonnet' } satisfies AgentConfig;
		expect(AgentConfigSchema.parse(legacyLiteral).targets).toHaveLength(1);
	});
});

describe('AgentsConfigSchema', () => {
	it('allows every phase to be omitted', () => {
		expect(AgentsConfigSchema.safeParse({}).success).toBe(true);
	});

	it('allows cli and model to each be specified independently', () => {
		expect(AgentsConfigSchema.safeParse({ review: { cli: 'claude' } }).success).toBe(true);
		expect(AgentsConfigSchema.safeParse({ review: { model: 'opus' } }).success).toBe(true);
	});

	it('accepts an implementationUnplanned override and validates its model for the cli', () => {
		expect(
			AgentsConfigSchema.safeParse({
				implementationUnplanned: { cli: 'codex', model: 'gpt-5.6-terra', reasoning: 'max' },
			}).success,
		).toBe(true);
		expect(
			AgentsConfigSchema.safeParse({
				implementationUnplanned: { cli: 'codex', model: 'opus' },
			}).success,
		).toBe(false);
	});

	it('accepts valid defaults block', () => {
		expect(
			AgentsConfigSchema.safeParse({
				defaults: {
					claude: 'sonnet',
					antigravity: 'Gemini 3.6 Flash (Medium)',
					codex: 'gpt-5.6-terra',
				},
			}).success,
		).toBe(true);
	});

	it('accepts a resolveProblem phase with targets, timeoutMs and prompt (issue #1384)', () => {
		const parsed = AgentsConfigSchema.parse({
			resolveProblem: {
				targets: [{ cli: 'claude', model: 'opus' }, { cli: 'codex' }],
				timeoutMs: 20 * 60 * 1000,
				prompt: 'Prefer a retry over a reset.',
			},
		});
		expect(parsed.resolveProblem).toMatchObject({
			timeoutMs: 20 * 60 * 1000,
			prompt: 'Prefer a retry over a reset.',
		});
		expect(parsed.resolveProblem?.targets).toHaveLength(2);
	});

	it('rejects a resolveProblem phase naming one CLI twice', () => {
		expect(
			AgentsConfigSchema.safeParse({
				resolveProblem: { targets: [{ cli: 'claude' }, { cli: 'claude', model: 'opus' }] },
			}).success,
		).toBe(false);
	});

	it('rejects invalid defaults block model names', () => {
		expect(
			AgentsConfigSchema.safeParse({
				defaults: {
					claude: 'Gemini 3.6 Flash (Medium)',
				},
			}).success,
		).toBe(false);
	});
});

describe('PipelineConfigSchema', () => {
	it('allows both phases to be omitted', () => {
		expect(PipelineConfigSchema.safeParse({}).success).toBe(true);
	});

	it('allows Planning autoAdvance to be set', () => {
		expect(PipelineConfigSchema.safeParse({ planning: { autoAdvance: true } }).success).toBe(true);
	});

	it('removes the legacy Implementation autoAdvance setting', () => {
		expect(PipelineConfigSchema.parse({ implementation: { autoAdvance: false } })).toEqual({});
	});

	it('rejects a non-boolean autoAdvance', () => {
		expect(PipelineConfigSchema.safeParse({ planning: { autoAdvance: 'yes' } }).success).toBe(
			false,
		);
	});

	it('allows SCM-event-driven phases to be disabled independently', () => {
		expect(
			PipelineConfigSchema.safeParse({
				review: { enabled: false },
				respondToReview: { enabled: false },
				respondToCi: { enabled: false },
			}).success,
		).toBe(true);
	});

	it('rejects Respond-to-review enabled while Review is disabled', () => {
		expect(
			PipelineConfigSchema.safeParse({
				review: { enabled: false },
				respondToReview: { enabled: true },
			}).success,
		).toBe(false);
		expect(PipelineConfigSchema.safeParse({ review: { enabled: false } }).success).toBe(false);
	});

	// The Tier 2 continuation budget (issue #503). Left unset here so
	// `resolveMaxContinuations` supplies the coded default — a Zod default would never
	// be seen, since the whole `pipeline` block is optional.
	it('leaves maxContinuations unset by default (read as the coded default)', () => {
		expect(PipelineConfigSchema.parse({}).maxContinuations).toBeUndefined();
	});

	it('accepts a positive integer maxContinuations', () => {
		expect(PipelineConfigSchema.parse({ maxContinuations: 4 })).toMatchObject({
			maxContinuations: 4,
		});
	});

	// Zero or a negative budget would be a silently disabled fallback rather than a
	// configured one; a fraction is a typo.
	it('rejects a non-positive or fractional maxContinuations', () => {
		expect(PipelineConfigSchema.safeParse({ maxContinuations: 0 }).success).toBe(false);
		expect(PipelineConfigSchema.safeParse({ maxContinuations: -1 }).success).toBe(false);
		expect(PipelineConfigSchema.safeParse({ maxContinuations: 1.5 }).success).toBe(false);
	});

	// The consecutive no-progress limit (issue #1256), validated exactly as the ceiling.
	it('leaves maxContinuationsWithoutProgress unset by default (read as the coded default)', () => {
		expect(PipelineConfigSchema.parse({}).maxContinuationsWithoutProgress).toBeUndefined();
	});

	it('accepts a positive integer maxContinuationsWithoutProgress', () => {
		expect(PipelineConfigSchema.parse({ maxContinuationsWithoutProgress: 3 })).toMatchObject({
			maxContinuationsWithoutProgress: 3,
		});
	});

	it('rejects a non-positive or fractional maxContinuationsWithoutProgress', () => {
		for (const value of [0, -1, 1.5])
			expect(
				PipelineConfigSchema.safeParse({ maxContinuationsWithoutProgress: value }).success,
			).toBe(false);
	});

	it('leaves automationLabel unset by default (read as the coded default)', () => {
		// Absent → undefined; `resolveAutomationLabel` supplies `swarm`, since the
		// whole `pipeline` block is optional and a Zod default would never be seen.
		expect(PipelineConfigSchema.parse({}).automationLabel).toBeUndefined();
	});

	it('accepts and trims an automationLabel', () => {
		expect(PipelineConfigSchema.parse({ automationLabel: '  automate  ' })).toMatchObject({
			automationLabel: 'automate',
		});
	});

	it('accepts an empty automationLabel as the explicit opt-out', () => {
		expect(PipelineConfigSchema.parse({ automationLabel: '' })).toMatchObject({
			automationLabel: '',
		});
	});

	// Issue #1384 — off by default, so absent stays absent (read through the resolvers).
	it('accepts resolveProblem enabled and a write cap from 1 to 50', () => {
		expect(PipelineConfigSchema.parse({ resolveProblem: { enabled: true } })).toMatchObject({
			resolveProblem: { enabled: true },
		});
		for (const maxWriteActions of [1, 50])
			expect(PipelineConfigSchema.safeParse({ resolveProblem: { maxWriteActions } }).success).toBe(
				true,
			);
	});

	it('rejects a resolveProblem write cap of 0, 51 or a fraction', () => {
		for (const maxWriteActions of [0, 51, 2.5])
			expect(PipelineConfigSchema.safeParse({ resolveProblem: { maxWriteActions } }).success).toBe(
				false,
			);
	});

	// Issue #1165 — opt-in, so absent stays absent (read as `false` in code).
	it('accepts requireAssignee as an optional boolean', () => {
		expect(PipelineConfigSchema.parse({}).requireAssignee).toBeUndefined();
		expect(PipelineConfigSchema.parse({ requireAssignee: true })).toMatchObject({
			requireAssignee: true,
		});
		expect(PipelineConfigSchema.safeParse({ requireAssignee: 'yes' }).success).toBe(false);
	});
});

describe('validateConfig', () => {
	it('parses a config with at least one project', () => {
		const config = validateConfig({ projects: [createMockProjectRecord()] });
		expect(config.projects).toHaveLength(1);
	});

	it('rejects a config with no projects', () => {
		expect(() => validateConfig({ projects: [] })).toThrow();
	});

	it('rejects a non-object config', () => {
		expect(() => validateConfig(null)).toThrow();
	});

	// Issue #1190 retired the project-wide job cap and the continuation priority that
	// ordered its waiters. A `swarm.config.json` written before then still states them, and
	// must keep loading: both objects are non-strict, so the keys are stripped, not refused.
	it('strips the retired job-cap and continuation-priority keys from an old config', () => {
		const legacy = {
			...createMockProjectRecord(),
			maxConcurrentJobs: 3,
			pipeline: { prioritizeContinuations: false, respondToCi: { enabled: true } },
		};

		const [project] = validateConfig({ projects: [legacy] }).projects;

		expect(project).not.toHaveProperty('maxConcurrentJobs');
		expect(project.pipeline).toEqual({ respondToCi: { enabled: true } });
	});

	it('is the SwarmConfigSchema parser', () => {
		expect(SwarmConfigSchema.safeParse({ projects: [createMockProjectRecord()] }).success).toBe(
			true,
		);
	});
});
