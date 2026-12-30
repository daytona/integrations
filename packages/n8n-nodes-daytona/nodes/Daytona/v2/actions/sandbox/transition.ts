import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { API_ENDPOINTS, MAX_QUEUE_TIMEOUT_SECONDS } from '../../helpers/constants';
import {
	conflictMessage,
	pendingWake,
	waitForSandboxStatus,
	waitForWake,
} from '../../helpers/sandbox';
import { daytonaApiRequest, forgetToolboxUrl, toNodeApiError } from '../../helpers/transport';
import type { AsyncOperation } from '../../helpers/types';
import { requireId, requireSeconds } from '../../helpers/utils';

export type Transition = 'start' | 'stop' | 'pause' | 'resume';

interface TransitionConfig {
	/** Status the sandbox reaches when the transition completes. */
	target: string;
	verb: string;
	sandboxIdDescription: string;
}

/** The transitions that need capacity, so they can wait for it. */
const WAKES: readonly Transition[] = ['start', 'resume'];

export const TRANSITIONS: Record<Transition, TransitionConfig> = {
	start: {
		target: 'running',
		verb: 'start',
		sandboxIdDescription:
			'ID of the stopped or paused persistent sandbox to start. Starting a paused sandbox cold-boots it from disk; use Resume to keep its memory.',
	},
	stop: {
		target: 'stopped',
		verb: 'stop',
		sandboxIdDescription: 'ID of the persistent sandbox to stop. Its disk is kept.',
	},
	pause: {
		target: 'paused',
		verb: 'pause',
		sandboxIdDescription: 'ID of the persistent sandbox to pause. Its memory and disk are kept.',
	},
	resume: {
		target: 'running',
		verb: 'resume',
		sandboxIdDescription: 'ID of the paused persistent sandbox to resume with its memory restored',
	},
};

export function transitionDescription(operation: Transition): INodeProperties[] {
	const config = TRANSITIONS[operation];
	const showOnly = { resource: ['sandbox'], operation: [operation] };
	return [
		{
			displayName: 'Sandbox ID',
			name: 'sandboxId',
			type: 'string',
			required: true,
			default: '',
			description: config.sandboxIdDescription,
			displayOptions: { show: showOnly },
		},
		{
			displayName: 'Wait Until Done',
			name: 'waitUntilDone',
			type: 'boolean',
			default: true,
			description: `Whether to wait until the sandbox is ${config.target} before returning. When off, the node returns the accepted status.`,
			displayOptions: { show: showOnly },
		},
		{
			displayName: 'Wait Timeout (Seconds)',
			name: 'waitTimeoutSeconds',
			type: 'number',
			default: 120,
			typeOptions: { minValue: 1, maxValue: 3600 },
			description: `Maximum time to wait for the sandbox to be ${config.target}`,
			displayOptions: { show: { ...showOnly, waitUntilDone: [true] } },
		},
		...(WAKES.includes(operation)
			? [
					{
						displayName: 'Queue Timeout (Seconds)',
						name: 'queueTimeoutSeconds',
						type: 'number' as const,
						default: 0,
						typeOptions: { minValue: 0, maxValue: MAX_QUEUE_TIMEOUT_SECONDS },
						description: `Maximum time Daytona keeps the ${operation} waiting when it has no free capacity. After that the sandbox is ${operation === 'start' ? 'stopped' : 'paused'} again. 0 uses the platform default (up to 24 hours). Wait Timeout only limits how long this node waits: the ${operation} goes on after it.`,
						displayOptions: { show: showOnly },
					},
				]
			: []),
	];
}

const ENDPOINTS: Record<Transition, (sandboxId: string) => string> = {
	start: API_ENDPOINTS.sandbox.start,
	stop: API_ENDPOINTS.sandbox.stop,
	pause: API_ENDPOINTS.sandbox.pause,
	resume: API_ENDPOINTS.sandbox.resume,
};

export async function executeTransition(
	this: IExecuteFunctions,
	operation: Transition,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const config = TRANSITIONS[operation];
	const sandboxId = requireId(
		this,
		this.getNodeParameter('sandboxId', itemIndex),
		'Sandbox ID',
		itemIndex,
	);
	const waitUntilDone = this.getNodeParameter('waitUntilDone', itemIndex, true) as boolean;
	const waitTimeoutSeconds = requireSeconds(
		this,
		this.getNodeParameter('waitTimeoutSeconds', itemIndex, 120),
		'Wait Timeout (Seconds)',
		itemIndex,
		{ max: 3600 },
	);

	const isWake = WAKES.includes(operation);
	const queueTimeoutSeconds = isWake
		? requireSeconds(
				this,
				this.getNodeParameter('queueTimeoutSeconds', itemIndex, 0),
				'Queue Timeout (Seconds)',
				itemIndex,
				{ min: 0, max: MAX_QUEUE_TIMEOUT_SECONDS },
			)
		: 0;

	let accepted: AsyncOperation;
	try {
		accepted = (await daytonaApiRequest.call(
			this,
			'POST',
			ENDPOINTS[operation](sandboxId),
			queueTimeoutSeconds > 0 ? { queue_timeout_seconds: queueTimeoutSeconds } : undefined,
		)) as AsyncOperation;
	} catch (error) {
		const conflict = conflictMessage(error);
		if (conflict === undefined) throw toNodeApiError(this, error);
		// A repeated start (for example a retry of this node) is refused while the first one still
		// waits for capacity: follow that one.
		const pending = isWake ? await pendingWake.call(this, sandboxId) : undefined;
		if (pending) {
			const { id, status, version = 0, start_pending, start_timeout_at } = pending;
			const joined = waitUntilDone
				? await waitForWake.call(
						this,
						sandboxId,
						{ verb: config.verb, version },
						{ timeoutMs: waitTimeoutSeconds * 1000 },
					)
				: { id, status, version, start_pending, start_timeout_at };
			return [{ json: joined as unknown as IDataObject, pairedItem: { item: itemIndex } }];
		}
		const persistentOnly = /not persistent/i.test(conflict);
		throw new NodeOperationError(
			this.getNode(),
			persistentOnly
				? `Sandbox "${sandboxId}" is not persistent, so it cannot ${config.verb}. Delete it instead, or create sandboxes with Persistent enabled to stop, start, pause and resume them.`
				: `Cannot ${config.verb} sandbox "${sandboxId}": ${conflict}`,
			{ itemIndex, description: conflict },
		);
	} finally {
		forgetToolboxUrl(this, sandboxId);
	}

	const timeoutMs = waitTimeoutSeconds * 1000;
	let done: AsyncOperation = accepted;
	if (waitUntilDone) {
		done =
			isWake && accepted.version !== undefined
				? await waitForWake.call(
						this,
						sandboxId,
						{ verb: config.verb, version: accepted.version },
						{ timeoutMs },
					)
				: await waitForSandboxStatus.call(this, sandboxId, config.target, { timeoutMs });
	}
	const json = done as unknown as IDataObject;

	return [{ json, pairedItem: { item: itemIndex } }];
}
