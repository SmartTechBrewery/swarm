import { KeyRound } from 'lucide-react';
import { formatRelativeTime } from '@/lib/format.js';
import type { WorkerLoginRequiredCli } from '@/types/workers.js';

/**
 * **Login required** (issue #1503, the dashboard half of issue #1500's record) —
 * which of this machine's CLIs reported on a real run that they are not logged in,
 * since when, and what to do about it.
 *
 * It sits beside {@link WorkerRateLimitCard} because both answer "why is this CLI
 * not taking work here?", but the two must not read alike. A cool-down ends by
 * itself at an instant the CLI named, so that card advises nothing. A lost login has
 * no return time and only a human on this host ends it — so this one is an action
 * item: a warning banner, the fix named outright, and the reassurance that nothing
 * else needs doing in SWARM, because the held work resumes by itself.
 *
 * **Per CLI**, like the cool-down card: a machine whose `claude` is logged out keeps
 * taking `codex` work. An empty list renders nothing — a lapsed or cleared record is
 * not a fact this screen keeps.
 */

const WARNING_PANEL_CLASS = 'p-4 bg-amber-950/20 border border-amber-900/30 rounded';

/**
 * The command that restores a CLI's login, where SWARM knows one. Only Claude's is
 * stated: it is the one a real outage named (`claude auth login`), and a guessed
 * command for another CLI would send an operator to a flag that may not exist.
 */
const LOGIN_COMMANDS: Record<string, string> = {
	claude: 'claude auth login',
};

interface WorkerLoginRequiredCardProps {
	/** The machine's live logged-out CLIs, ordered by CLI; `[]` renders nothing. */
	loginRequiredClis: WorkerLoginRequiredCli[];
}

export function WorkerLoginRequiredCard({ loginRequiredClis }: WorkerLoginRequiredCardProps) {
	if (loginRequiredClis.length === 0) return null;
	return (
		<ul className="space-y-2">
			{loginRequiredClis.map((record) => (
				<li key={record.cli} className={WARNING_PANEL_CLASS}>
					<div className="flex gap-3">
						<KeyRound className="w-5 h-5 text-amber-500 shrink-0" aria-hidden="true" />
						<div className="space-y-1.5">
							<h3 className="text-xs font-semibold text-amber-200">
								<span className="font-mono">{record.cli}</span> is logged out on this machine
							</h3>
							<p className="text-xs text-amber-200/70">
								First reported:{' '}
								<span title={new Date(record.observedAt).toLocaleString()}>
									{formatRelativeTime(record.observedAt)}
								</span>
								{record.lastObservedAt !== record.observedAt ? (
									<>
										{' '}
										· last reported:{' '}
										<span title={new Date(record.lastObservedAt).toLocaleString()}>
											{formatRelativeTime(record.lastObservedAt)}
										</span>
									</>
								) : null}
							</p>
							{record.detail ? (
								<p className="text-xs text-amber-200/70">
									Reported by the run: <span className="font-mono">{record.detail}</span>
								</p>
							) : null}
							<p className="text-xs text-amber-200/70">
								Log <span className="font-mono">{record.cli}</span> in on this machine
								{LOGIN_COMMANDS[record.cli] ? (
									<>
										{' '}
										(<code className="font-mono">{LOGIN_COMMANDS[record.cli]}</code>)
									</>
								) : null}
								. Nothing needs changing in SWARM: it routes no {record.cli} work here until then,
								every other CLI this machine declares keeps taking work, and the held work resumes
								by itself within an hour of the login returning.
							</p>
						</div>
					</div>
				</li>
			))}
		</ul>
	);
}
