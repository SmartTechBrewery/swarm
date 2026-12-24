import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../../../src/db/client.js';
import {
	claimEpisodeRepair,
	claimEpisodeRepairExhaustedReport,
	claimEpisodeReport,
	claimEpisodeRerun,
	claimEpisodeRerunPassedHead,
	claimNextEpisodeRepairAttempt,
	findRerunPassedResolutions,
	findStandingEpisodeCheckForHead,
	findStandingEpisodeRepairTasks,
	findStandingEpisodes,
	isSharedCheckRepairTask,
	listEpisodeAffectedHeads,
	listRecentCheckFailureObservations,
	listSharedCheckReportEpisodeIds,
	listStandingEpisodesForRepository,
	listStandingRepairEpisodes,
	markEpisodeRepairMerged,
	openEpisode,
	readEpisodeRepairs,
	recordCheckFailureObservations,
	recordEpisodeRepair,
	recordEpisodeRerunResult,
	releaseEpisodeRerun,
	releaseEpisodeRerunPassedHead,
	resolveEpisode,
	type SharedCheckRepairAttempt,
	stampEpisodeBaseHead,
} from '../../../src/db/repositories/sharedCheckFailuresRepository.js';
import { runs } from '../../../src/db/schema/runs.js';
import {
	sharedCheckFailureEpisodes,
	sharedCheckFailureObservations,
} from '../../../src/db/schema/sharedCheckFailures.js';
import { truncateAll } from '../helpers/db.js';
import { seedProject } from '../helpers/seed.js';

const PROJECT_ID = 'proj-shared-check-failures';
const REPO = 'SmartTechBrewery/shared-check';
const HOUR = 60 * 60 * 1000;

const head = (prNumber: string, headSha: string) => ({
	projectId: PROJECT_ID,
	repository: REPO,
	prNumber,
	headSha,
});

const longAgo = () => new Date(Date.now() - 24 * HOUR);

// issue #1464 — what only Postgres can prove: the observation upsert is idempotent,
// the partial unique index allows one standing episode per check, an expired one is
// resolved and replaced, and the report claim is won once.
describe.skipIf(!process.env.SWARM_TEST_DB_AVAILABLE)('sharedCheckFailuresRepository', () => {
	beforeEach(async () => {
		await truncateAll();
		await seedProject({ id: PROJECT_ID, repo: REPO });
	});

	it('records one sighting per head and check however often it is seen', async () => {
		await recordCheckFailureObservations(head('10', 'h10'), ['Verify', 'lint']);
		await recordCheckFailureObservations(head('10', 'h10'), ['Verify']);
		await recordCheckFailureObservations(head('11', 'h11'), ['Verify']);

		expect(await getDb().select().from(sharedCheckFailureObservations)).toHaveLength(3);
		const recent = await listRecentCheckFailureObservations(
			PROJECT_ID,
			REPO,
			['Verify'],
			new Date(Date.now() - HOUR),
		);
		expect(recent.map((row) => row.prNumber).sort()).toEqual(['10', '11']);
		expect(
			await listRecentCheckFailureObservations(
				PROJECT_ID,
				REPO,
				['Verify'],
				new Date(Date.now() + HOUR),
			),
		).toEqual([]);
	});

	it('keeps one standing episode per check, and a second open answers it', async () => {
		const first = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		const second = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());

		expect(first.created).toBe(true);
		expect(second).toEqual({ episode: first.episode, created: false });
		expect(await getDb().select().from(sharedCheckFailureEpisodes)).toHaveLength(1);
		expect(
			(await findStandingEpisodes(PROJECT_ID, REPO, ['Verify', 'lint'], longAgo())).map(
				(row) => row.checkName,
			),
		).toEqual(['Verify']);
	});

	it('keeps the failure signature an episode opened on (issue #1492)', async () => {
		const signature = [{ check: 'Verify', attempt: 2, failedStep: 'Run unit tests' }];
		const first = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo(), signature);
		const second = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo(), [
			{ check: 'Verify', attempt: 1, failedStep: 'Lint' },
		]);
		const unsigned = await openEpisode(PROJECT_ID, REPO, 'lint', longAgo());

		expect(first.episode.failureSignature).toEqual(signature);
		expect(second.episode.failureSignature).toEqual(signature);
		expect(unsigned.episode.failureSignature).toBeNull();
		const standing = await findStandingEpisodes(PROJECT_ID, REPO, ['Verify'], longAgo());
		expect(standing.map((row) => row.failureSignature)).toEqual([signature]);
	});

	it('resolves an expired episode and opens its successor', async () => {
		const old = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		// Everything opened up to now counts as expired.
		const next = await openEpisode(PROJECT_ID, REPO, 'Verify', new Date(Date.now() + 1000));

		expect(next.created).toBe(true);
		expect(next.episode.id).not.toBe(old.episode.id);
		const rows = await getDb().select().from(sharedCheckFailureEpisodes);
		const expired = rows.find((row) => row.id === old.episode.id);
		expect(expired?.resolution).toBe('expired');
		expect(expired?.resolvedAt).not.toBeNull();
		// An episode older than the bound no longer stands.
		expect(
			await findStandingEpisodes(PROJECT_ID, REPO, ['Verify'], new Date(Date.now() + 1000)),
		).toEqual([]);
	});

	it('lets one caller win the report claim', async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		const claims = await Promise.all([
			claimEpisodeReport(episode.id),
			claimEpisodeReport(episode.id),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);
	});

	it('finds the standing episode covering a sighted head, and only that head', async () => {
		await recordCheckFailureObservations(head('10', 'h10'), ['Verify']);
		expect(await findStandingEpisodeCheckForHead(head('10', 'h10'), longAgo())).toBeUndefined();

		await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		expect(await findStandingEpisodeCheckForHead(head('10', 'h10'), longAgo())).toBe('Verify');
		expect(await findStandingEpisodeCheckForHead(head('10', 'newer'), longAgo())).toBeUndefined();
		expect(await findStandingEpisodeCheckForHead(head('12', 'h12'), longAgo())).toBeUndefined();
	});

	// issue #1471 — the base-branch-health sweep's half.
	it('stamps the base head once and lists it with the standing episode', async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		expect(await listStandingEpisodesForRepository(PROJECT_ID, REPO, longAgo())).toEqual([
			{
				...episode,
				baseHeadSha: null,
				rerunCount: 0,
				lastRerunAt: null,
				rerunHeadSha: null,
				rerunPrNumber: null,
				lastRerunResult: null,
			},
		]);

		expect(await stampEpisodeBaseHead(episode.id, 'base-1')).toBe(true);
		// A later stamp never moves the reference a resume is judged by.
		expect(await stampEpisodeBaseHead(episode.id, 'base-2')).toBe(false);
		const [listed] = await listStandingEpisodesForRepository(PROJECT_ID, REPO, longAgo());
		expect(listed?.baseHeadSha).toBe('base-1');
		expect(await listStandingEpisodesForRepository(PROJECT_ID, 'Other/repo', longAgo())).toEqual(
			[],
		);
	});

	it('resolves an episode base-advanced for exactly one caller', async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		const wins = await Promise.all([
			resolveEpisode(episode.id, 'base-advanced'),
			resolveEpisode(episode.id, 'base-advanced'),
		]);

		expect(wins.filter(Boolean)).toHaveLength(1);
		const [row] = await getDb().select().from(sharedCheckFailureEpisodes);
		expect(row?.resolution).toBe('base-advanced');
		expect(row?.resolvedAt).not.toBeNull();
		expect(await listStandingEpisodesForRepository(PROJECT_ID, REPO, longAgo())).toEqual([]);
		expect(await stampEpisodeBaseHead(episode.id, 'base-1')).toBe(false);
		// The check is free to open a fresh episode, judged per head again.
		expect((await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo())).created).toBe(true);
	});

	it("lists each pull request's latest sighted head of the episode's check", async () => {
		await recordCheckFailureObservations(head('10', 'old'), ['Verify']);
		await getDb()
			.update(sharedCheckFailureObservations)
			.set({ observedAt: new Date(Date.now() - HOUR) });
		await recordCheckFailureObservations(head('10', 'h10'), ['Verify']);
		await recordCheckFailureObservations(head('11', 'h11'), ['Verify', 'lint']);
		await recordCheckFailureObservations(head('12', 'h12'), ['lint']);

		const heads = await listEpisodeAffectedHeads(PROJECT_ID, REPO, 'Verify', longAgo());
		expect(heads.sort((a, b) => a.prNumber.localeCompare(b.prNumber))).toEqual([
			{ prNumber: '10', headSha: 'h10' },
			{ prNumber: '11', headSha: 'h11' },
		]);
		expect(
			await listEpisodeAffectedHeads(PROJECT_ID, REPO, 'Verify', new Date(Date.now() + HOUR)),
		).toEqual([]);
	});

	// issue #1491 — the spaced re-runs' compare-and-swap claim, its rollback, and the verdict.
	it('lets one caller claim each spaced re-run, and none while one awaits its verdict', async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		const claims = await Promise.all([
			claimEpisodeRerun(episode.id, 0, { prNumber: '10', headSha: 'h10' }),
			claimEpisodeRerun(episode.id, 0, { prNumber: '11', headSha: 'h11' }),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);
		const [claimed] = await listStandingEpisodesForRepository(PROJECT_ID, REPO, longAgo());
		expect(claimed).toMatchObject({ rerunCount: 1, lastRerunResult: null });
		expect(claimed?.lastRerunAt).toBeInstanceOf(Date);
		expect(claimed?.rerunHeadSha).toMatch(/^h1[01]$/);

		// The next attempt waits for this one's verdict.
		expect(await claimEpisodeRerun(episode.id, 1, { prNumber: '10', headSha: 'h10' })).toBe(false);
		const verdicts = await Promise.all([
			recordEpisodeRerunResult(episode.id, 1, 'failed'),
			recordEpisodeRerunResult(episode.id, 1, 'failed'),
		]);
		expect(verdicts.filter(Boolean)).toHaveLength(1);
		// A stale count claims nothing; the current one does, and clears the verdict.
		expect(await claimEpisodeRerun(episode.id, 0, { prNumber: '10', headSha: 'h10' })).toBe(false);
		expect(await claimEpisodeRerun(episode.id, 1, { prNumber: '10', headSha: 'h10' })).toBe(true);
		const [second] = await listStandingEpisodesForRepository(PROJECT_ID, REPO, longAgo());
		expect(second).toMatchObject({
			rerunCount: 2,
			rerunPrNumber: '10',
			rerunHeadSha: 'h10',
			lastRerunResult: null,
		});

		await resolveEpisode(episode.id, 'rerun-passed');
		const [row] = await getDb().select().from(sharedCheckFailureEpisodes);
		expect(row?.resolution).toBe('rerun-passed');
		expect(await claimEpisodeRerun(episode.id, 2, { prNumber: '10', headSha: 'h10' })).toBe(false);
	});

	it('reads when each check last resolved rerun-passed, and nothing for another resolution', async () => {
		const verify = (await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo())).episode;
		const lint = (await openEpisode(PROJECT_ID, REPO, 'lint', longAgo())).episode;
		await openEpisode(PROJECT_ID, REPO, 'build', longAgo());
		await resolveEpisode(verify.id, 'rerun-passed');
		await resolveEpisode(lint.id, 'base-advanced');

		const resolutions = await findRerunPassedResolutions(
			PROJECT_ID,
			REPO,
			['Verify', 'lint', 'build'],
			longAgo(),
		);
		const [row] = await getDb()
			.select()
			.from(sharedCheckFailureEpisodes)
			.where(eq(sharedCheckFailureEpisodes.id, verify.id));
		expect([...resolutions.keys()]).toEqual(['Verify']);
		expect(resolutions.get('Verify')).toEqual(row?.resolvedAt);
		// Outside the window, and for an unknown check, there is none.
		expect(
			await findRerunPassedResolutions(PROJECT_ID, REPO, ['Verify'], new Date(Date.now() + HOUR)),
		).toEqual(new Map());
		expect(await findRerunPassedResolutions(PROJECT_ID, REPO, [], longAgo())).toEqual(new Map());
	});

	it('hands a spaced re-run claim back to the state it was taken from', async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		await claimEpisodeRerun(episode.id, 0, { prNumber: '10', headSha: 'h10' });
		await recordEpisodeRerunResult(episode.id, 1, 'failed');
		const [before] = await listStandingEpisodesForRepository(PROJECT_ID, REPO, longAgo());
		if (!before) throw new Error('no standing episode');

		expect(await claimEpisodeRerun(episode.id, 1, { prNumber: '11', headSha: 'h11' })).toBe(true);
		await releaseEpisodeRerun(before);
		const [after] = await listStandingEpisodesForRepository(PROJECT_ID, REPO, longAgo());
		expect(after).toEqual(before);
		// The same attempt can be claimed again.
		expect(await claimEpisodeRerun(episode.id, 1, { prNumber: '11', headSha: 'h11' })).toBe(true);
	});

	it("claims a head's rerun-passed re-run once per episode, again only after a release", async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		const h11 = { prNumber: '11', headSha: 'h11' };
		const claims = await Promise.all([
			claimEpisodeRerunPassedHead(episode.id, h11),
			claimEpisodeRerunPassedHead(episode.id, h11),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);
		// A later pass finds it claimed; another head, or the same PR on a new head, is not.
		expect(await claimEpisodeRerunPassedHead(episode.id, h11)).toBe(false);
		expect(await claimEpisodeRerunPassedHead(episode.id, { prNumber: '12', headSha: 'h12' })).toBe(
			true,
		);
		expect(await claimEpisodeRerunPassedHead(episode.id, { prNumber: '11', headSha: 'h11b' })).toBe(
			true,
		);

		await releaseEpisodeRerunPassedHead(episode.id, h11);
		const [row] = await getDb()
			.select({ heads: sharedCheckFailureEpisodes.rerunPassedHeads })
			.from(sharedCheckFailureEpisodes)
			.where(eq(sharedCheckFailureEpisodes.id, episode.id));
		expect(row?.heads).toEqual(['12:h12', '11:h11b']);
		expect(await claimEpisodeRerunPassedHead(episode.id, h11)).toBe(true);

		await resolveEpisode(episode.id, 'rerun-passed');
		expect(await claimEpisodeRerunPassedHead(episode.id, { prNumber: '13', headSha: 'h13' })).toBe(
			false,
		);
	});

	// issue #1489 — the base-branch repair's once-only claim and the reads keyed on its task.
	it('lets one caller win the repair claim, and none on a resolved episode', async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		const claims = await Promise.all([
			claimEpisodeRepair(episode.id),
			claimEpisodeRepair(episode.id),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);

		const { episode: other } = await openEpisode(PROJECT_ID, REPO, 'lint', longAgo());
		await resolveEpisode(other.id, 'base-advanced');
		expect(await claimEpisodeRepair(other.id)).toBe(false);
	});

	it('finds the recorded repair task while its episode stands, and within the grace once resolved', async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		expect(await findStandingEpisodeRepairTasks(PROJECT_ID, REPO, ['Verify'], longAgo())).toEqual(
			[],
		);
		expect(await isSharedCheckRepairTask(PROJECT_ID, REPO, '900', longAgo())).toBe(false);

		await recordEpisodeRepair(episode.id, { workItemId: 'card-1', taskId: '900' });

		expect(
			await findStandingEpisodeRepairTasks(PROJECT_ID, REPO, ['Verify', 'lint'], longAgo()),
		).toEqual([{ checkName: 'Verify', repairTaskId: '900' }]);
		expect(await isSharedCheckRepairTask(PROJECT_ID, REPO, '900', longAgo())).toBe(true);
		expect(await isSharedCheckRepairTask(PROJECT_ID, REPO, '901', longAgo())).toBe(false);
		expect(await isSharedCheckRepairTask(PROJECT_ID, 'other/repo', '900', longAgo())).toBe(false);

		await resolveEpisode(episode.id, 'base-advanced');
		expect(await findStandingEpisodeRepairTasks(PROJECT_ID, REPO, ['Verify'], longAgo())).toEqual(
			[],
		);
		expect(await isSharedCheckRepairTask(PROJECT_ID, REPO, '900', longAgo())).toBe(true);
		expect(
			await isSharedCheckRepairTask(PROJECT_ID, REPO, '900', new Date(Date.now() + HOUR)),
		).toBe(false);
	});

	// issue #1493 — what the dashboard reads the repair through: the report run's
	// episode out of its diagnosis JSON, and the repair task's runs in the episode's
	// own repository, newest first.
	it("reads a report run's episode and that episode's repair with its task's runs", async () => {
		const { episode } = await openEpisode(PROJECT_ID, REPO, 'Verify', longAgo());
		const insertRun = async (values: Partial<typeof runs.$inferInsert>) => {
			const [row] = await getDb()
				.insert(runs)
				.values({ projectId: PROJECT_ID, repository: REPO, phase: 'implementation', ...values })
				.returning({ id: runs.id });
			return row.id;
		};
		const diagnosis = { title: 't', message: 'm', recovery: 'r' };
		const report = await insertRun({
			taskId: '10-ci',
			phase: 'respond-to-ci',
			status: 'failed',
			failureDiagnosis: { ...diagnosis, kind: 'shared-check-failure', episodeId: episode.id },
		});
		const legacyReport = await insertRun({
			taskId: '11-ci',
			phase: 'respond-to-ci',
			status: 'failed',
			failureDiagnosis: { ...diagnosis, kind: 'shared-check-failure' },
		});
		const otherFailure = await insertRun({
			taskId: '12',
			status: 'failed',
			failureDiagnosis: { ...diagnosis, kind: 'user-terminated' },
		});

		expect(await listSharedCheckReportEpisodeIds([report, legacyReport, otherFailure])).toEqual(
			new Map([[report, episode.id]]),
		);
		expect(await readEpisodeRepairs([episode.id])).toEqual(
			new Map([
				[
					episode.id,
					{
						repairWorkItemId: null,
						repairTaskId: null,
						repairAttempts: 0,
						repairMergedAt: null,
						repairExhaustedReportedAt: null,
						runs: [],
					},
				],
			]),
		);

		await recordEpisodeRepair(episode.id, { workItemId: 'card-1', taskId: '900' });
		await insertRun({
			taskId: '900',
			startedAt: new Date(Date.now() - 2 * HOUR),
			workItemUrl: 'https://example.test/issues/900',
			producedPrUrl: 'https://example.test/pull/901',
		});
		await insertRun({
			taskId: '900',
			phase: 'review',
			startedAt: new Date(Date.now() - HOUR),
			reviewMergeOutcome: 'merged',
		});
		await insertRun({ taskId: '900', repository: 'other/repo' });

		const repair = (await readEpisodeRepairs([episode.id, 'missing'])).get(episode.id);
		expect(repair).toEqual({
			repairWorkItemId: 'card-1',
			repairTaskId: '900',
			repairAttempts: 0,
			repairMergedAt: null,
			repairExhaustedReportedAt: null,
			runs: [
				{
					phase: 'review',
					workItemUrl: null,
					producedPrUrl: null,
					reviewMergeOutcome: 'merged',
				},
				{
					phase: 'implementation',
					workItemUrl: 'https://example.test/issues/900',
					producedPrUrl: 'https://example.test/pull/901',
					reviewMergeOutcome: null,
				},
			],
		});
	});

	// issue #1490 — the repair bound's claims are conditional updates keyed on the
	// failed attempt's task and count, so only Postgres can prove one winner each.
	describe('repair attempts (issue #1490)', () => {
		const failedAttempt = (
			overrides: Partial<SharedCheckRepairAttempt> = {},
		): SharedCheckRepairAttempt => ({
			attempt: 1,
			workItemId: 'card-1',
			taskId: '900',
			prNumber: null,
			outcome: 'implementation-failed',
			endedAt: new Date().toISOString(),
			...overrides,
		});

		async function repairing(check = 'Verify') {
			const { episode } = await openEpisode(PROJECT_ID, REPO, check, longAgo());
			await claimEpisodeRepair(episode.id);
			await recordEpisodeRepair(episode.id, { workItemId: 'card-1', taskId: '900' });
			return episode;
		}

		it('lists a standing episode with an active repair as its first attempt', async () => {
			const episode = await repairing();
			await openEpisode(PROJECT_ID, REPO, 'lint', longAgo());

			expect(await listStandingRepairEpisodes(PROJECT_ID, REPO, longAgo())).toEqual([
				expect.objectContaining({
					id: episode.id,
					checkName: 'Verify',
					repairWorkItemId: 'card-1',
					repairTaskId: '900',
					repairAttempts: 1,
					repairHistory: [],
					repairMergedAt: null,
				}),
			]);
		});

		it('records the first sighting of a merge once, for the active task only', async () => {
			const episode = await repairing();
			expect(await markEpisodeRepairMerged(episode.id, '901')).toBe(false);
			expect(await markEpisodeRepairMerged(episode.id, '900')).toBe(true);
			expect(await markEpisodeRepairMerged(episode.id, '900')).toBe(false);
			const [listed] = await listStandingRepairEpisodes(PROJECT_ID, REPO, longAgo());
			expect(listed?.repairMergedAt).toBeInstanceOf(Date);
			// issue #1493 — the dashboard's read sees the same merge record.
			expect(
				(await readEpisodeRepairs([episode.id])).get(episode.id)?.repairMergedAt,
			).toBeInstanceOf(Date);
		});

		it('lets one caller claim the next attempt, appending the failed one and clearing the repair', async () => {
			const episode = await repairing();
			await markEpisodeRepairMerged(episode.id, '900');
			const failed = failedAttempt();
			const claims = await Promise.all([
				claimNextEpisodeRepairAttempt(episode.id, failed),
				claimNextEpisodeRepairAttempt(episode.id, failed),
			]);
			expect(claims.filter(Boolean)).toHaveLength(1);

			const [row] = await getDb()
				.select()
				.from(sharedCheckFailureEpisodes)
				.where(eq(sharedCheckFailureEpisodes.id, episode.id));
			expect(row).toMatchObject({
				repairAttempts: 2,
				repairHistory: [failed],
				repairTaskId: null,
				repairWorkItemId: null,
				repairMergedAt: null,
			});
			// With no active repair it is no longer followed up …
			expect(await listStandingRepairEpisodes(PROJECT_ID, REPO, longAgo())).toEqual([]);
			// … while the dashboard's read still sees the attempt count (issue #1493).
			expect((await readEpisodeRepairs([episode.id])).get(episode.id)).toMatchObject({
				repairWorkItemId: null,
				repairTaskId: null,
				repairAttempts: 2,
				repairMergedAt: null,
			});

			// … until the next card is recorded; a stale claim on the old task loses.
			await recordEpisodeRepair(episode.id, { workItemId: 'card-2', taskId: '902' });
			expect(await claimNextEpisodeRepairAttempt(episode.id, failed)).toBe(false);
			const [listed] = await listStandingRepairEpisodes(PROJECT_ID, REPO, longAgo());
			expect(listed).toMatchObject({ repairTaskId: '902', repairAttempts: 2 });
		});

		it('claims no next attempt on a resolved episode', async () => {
			const episode = await repairing();
			await resolveEpisode(episode.id, 'base-advanced');
			expect(await claimNextEpisodeRepairAttempt(episode.id, failedAttempt())).toBe(false);
		});

		it('lets one caller claim the exhaustion report, answering the whole history', async () => {
			const episode = await repairing();
			const first = failedAttempt();
			await claimNextEpisodeRepairAttempt(episode.id, first);
			await recordEpisodeRepair(episode.id, { workItemId: 'card-2', taskId: '902' });
			const last = failedAttempt({ attempt: 2, workItemId: 'card-2', taskId: '902' });

			expect(await claimEpisodeRepairExhaustedReport(episode.id, failedAttempt())).toBeNull();
			const claims = await Promise.all([
				claimEpisodeRepairExhaustedReport(episode.id, last),
				claimEpisodeRepairExhaustedReport(episode.id, last),
			]);
			expect(claims.filter((history) => history !== null)).toEqual([[first, last]]);
			expect(await listStandingRepairEpisodes(PROJECT_ID, REPO, longAgo())).toEqual([]);
			// issue #1493 — the dashboard reads the claimed report, with the last task kept.
			expect((await readEpisodeRepairs([episode.id])).get(episode.id)).toMatchObject({
				repairTaskId: '902',
				repairAttempts: 2,
				repairExhaustedReportedAt: expect.any(Date),
			});
		});
	});
});
