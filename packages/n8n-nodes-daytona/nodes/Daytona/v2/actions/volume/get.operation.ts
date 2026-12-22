import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { daytonaApiRequest } from '../../helpers/transport';
import { requireNonEmpty } from '../../helpers/utils';

const showOnly = { resource: ['volume'], operation: ['get'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Volume Name or ID',
		name: 'volumeId',
		type: 'string',
		required: true,
		default: '',
		description: 'Name or <code>vol_</code> ID of the volume to retrieve',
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

	const volume = (await daytonaApiRequest.call(
		this,
		'GET',
		API_ENDPOINTS.volume.get(volumeId),
		undefined,
		{ retry: true },
	)) as IDataObject;

	return [{ json: volume, pairedItem: { item: itemIndex } }];
}
