import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { conflictMessage, waitForSandboxStatus } from '../../helpers/sandbox';
import { daytonaApiRequest, forgetToolboxUrl, toNodeApiError } from '../../helpers/transport';
import type { AsyncOperation } from '../../helpers/types';
import { requireNonEmpty, requireSeconds } from '../../helpers/utils';

export type Transition = 'start' | 'stop' | 'pause' | 'resume';

interface TransitionConfig {
	/** Status the sandbox reaches when the transition completes. */
	target: string;
	verb: string;
	sandboxIdDescription: string;
}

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
	const sandboxId = requireNonEmpty(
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

	let accepted: AsyncOperation;
	try {
		accepted = (await daytonaApiRequest.call(
			this,
			'POST',
			ENDPOINTS[operation](sandboxId),
		)) as AsyncOperation;
	} catch (error) {
		const conflict = conflictMessage(error);
		if (conflict === undefined) throw toNodeApiError(this, error);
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

	const json = (waitUntilDone
		? await waitForSandboxStatus.call(this, sandboxId, config.target, {
				timeoutMs: waitTimeoutSeconds * 1000,
			})
		: accepted) as unknown as IDataObject;

	return [{ json, pairedItem: { item: itemIndex } }];
}
