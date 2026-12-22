import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { conflictMessage } from '../../helpers/sandbox';
import { daytonaApiRequest, toNodeApiError } from '../../helpers/transport';
import { requireNonEmpty } from '../../helpers/utils';

const showOnly = { resource: ['volume'], operation: ['delete'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Volume Name or ID',
		name: 'volumeId',
		type: 'string',
		required: true,
		default: '',
		description: 'Name or <code>vol_</code> ID of the volume to delete',
		displayOptions: { show: showOnly },
	},
];

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const volumeId = requireNonEmpty(
		this,
		this.getNodeParameter('volumeId', itemIndex),
		'Volume Name or ID',
		itemIndex,
	);

	let response: IDataObject | undefined;
	try {
		// Asynchronous (202), and repeating it is harmless, so it is safe to retry.
		response = (await daytonaApiRequest.call(
			this,
			'DELETE',
			API_ENDPOINTS.volume.delete(volumeId),
			undefined,
			{ retry: true },
		)) as IDataObject | undefined;
	} catch (error) {
		const conflict = conflictMessage(error);
		if (conflict === undefined) throw toNodeApiError(this, error);
		throw new NodeOperationError(
			this.getNode(),
			`Volume "${volumeId}" is still attached to a sandbox and cannot be deleted yet. Delete the sandboxes that mount it, then retry later: the platform can keep a volume attached for a while after its sandbox is deleted.`,
			{ itemIndex, description: conflict },
		);
	}

	const json: IDataObject = {
		success: true,
		volume_id: volumeId,
		status: (response?.status as string | undefined) ?? 'deleted',
	};
	return [{ json, pairedItem: { item: itemIndex } }];
}
