import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { waitForSandboxStatus } from '../../helpers/sandbox';
import { daytonaApiRequest, forgetToolboxUrl } from '../../helpers/transport';
import type { AsyncOperation } from '../../helpers/types';
import { requireNonEmpty, requireSeconds } from '../../helpers/utils';

const showOnly = { resource: ['sandbox'], operation: ['delete'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Sandbox ID',
		name: 'sandboxId',
		type: 'string',
		required: true,
		default: '',
		description: 'ID of the sandbox to delete',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Wait Until Deleted',
		name: 'waitUntilDeleted',
		type: 'boolean',
		default: true,
		description:
			'Whether to wait until the deletion completes. Deletion is asynchronous; when off, the node returns as soon as it is accepted.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Wait Timeout (Seconds)',
		name: 'waitTimeoutSeconds',
		type: 'number',
		default: 120,
		typeOptions: { minValue: 1, maxValue: 3600 },
		description: 'Maximum time to wait for the sandbox to be deleted',
		displayOptions: { show: { ...showOnly, waitUntilDeleted: [true] } },
	},
];

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const sandboxId = requireNonEmpty(
		this,
		this.getNodeParameter('sandboxId', itemIndex),
		'Sandbox ID',
		itemIndex,
	);
	const waitUntilDeleted = this.getNodeParameter('waitUntilDeleted', itemIndex, true) as boolean;
	const waitTimeoutSeconds = requireSeconds(
		this,
		this.getNodeParameter('waitTimeoutSeconds', itemIndex, 120),
		'Wait Timeout (Seconds)',
		itemIndex,
		{ max: 3600 },
	);

	let accepted: AsyncOperation;
	try {
		// Deleting is idempotent (a repeat answers 202 again), so it is safe to retry.
		accepted = (await daytonaApiRequest.call(
			this,
			'DELETE',
			API_ENDPOINTS.sandbox.delete(sandboxId),
			undefined,
			{ retry: true },
		)) as AsyncOperation;
	} finally {
		forgetToolboxUrl(this, sandboxId);
	}

	let status = accepted?.status ?? 'deleting';
	if (waitUntilDeleted && status !== 'deleted') {
		const sandbox = await waitForSandboxStatus.call(this, sandboxId, 'deleted', {
			timeoutMs: waitTimeoutSeconds * 1000,
		});
		status = sandbox.status;
	}

	const json: IDataObject = { success: true, sandbox_id: sandboxId, status };
	return [{ json, pairedItem: { item: itemIndex } }];
}
