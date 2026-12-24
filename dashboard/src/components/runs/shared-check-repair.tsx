import { ExternalLink } from 'lucide-react';
import { Badge, type BadgeTone } from '@/components/ui/badge.js';
import type { SharedCheckRepair } from '@/types/runs.js';

/**
 * How each repair state reads (issue #1493): the badge word and one sentence of
 * what it means for the affected pull requests.
 */
const REPAIR_STATE_COPY: Record<
	SharedCheckRepair['state'],
	{ badge: string; tone: BadgeTone; explanation: string }
> = {
	none: {
		badge: 'No repair',
		tone: 'neutral',
		explanation: 'SWARM has not started a base-branch repair for this check.',
	},
	'in-progress': {
		badge: 'Repair in progress',
		tone: 'caution',
		explanation: 'SWARM is repairing this check on the base branch.',
	},
	merged: {
		badge: 'Repair merged',
		tone: 'positive',
		explanation:
			"SWARM's base-branch repair has merged; the affected pull requests resume on the updated base branch.",
	},
	exhausted: {
		badge: 'Repair exhausted',
		tone: 'negative',
		explanation:
			'SWARM ran out of repair attempts and stopped repairing; the base branch needs a person to fix this check.',
	},
};

const LINK_CLASS =
	'inline-flex items-center gap-1 text-violet-400 hover:text-violet-300 hover:underline';

/**
 * A shared check failure episode's base-branch repair (issue #1493): a state badge,
 * what it means, and links to the repair card and its pull request once the server
 * has them. Shown on the report run's diagnosis and on the WIP panel's waiting
 * holder; `compact` drops the explanation for the panel's narrow column.
 */
export function SharedCheckRepairLine({
	repair,
	compact = false,
}: {
	repair: SharedCheckRepair;
	compact?: boolean;
}) {
	const copy = REPAIR_STATE_COPY[repair.state];
	return (
		<div
			data-testid="shared-check-repair"
			className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs ${compact ? 'md:justify-end' : ''}`}
		>
			<Badge tone={copy.tone}>{copy.badge}</Badge>
			{!compact && <span className="text-zinc-300">{copy.explanation}</span>}
			{repair.workItemUrl && (
				<a
					href={repair.workItemUrl}
					target="_blank"
					rel="noopener noreferrer"
					className={LINK_CLASS}
				>
					Repair card
					<ExternalLink className="h-3 w-3" />
				</a>
			)}
			{repair.prUrl && (
				<a href={repair.prUrl} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
					Repair pull request
					<ExternalLink className="h-3 w-3" />
				</a>
			)}
		</div>
	);
}
