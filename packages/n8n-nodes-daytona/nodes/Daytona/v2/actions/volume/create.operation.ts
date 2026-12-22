import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { daytonaApiRequest } from '../../helpers/transport';
import { requireNonEmpty, requireWholeNumber } from '../../helpers/utils';

const showOnly = { resource: ['volume'], operation: ['create'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Name',
		name: 'name',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'my-volume',
		description: 'Project-unique name for the new volume',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Type',
		name: 'type',
		type: 'options',
		default: 'bucket',
		options: [
			{
				name: 'Bucket',
				value: 'bucket',
				description: 'A managed object-storage bucket mounted as a filesystem',
			},
			{
				name: 'Disk',
				value: 'disk',
				description: 'A block-storage disk (must be enabled for the organization)',
			},
		],
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Size (GiB)',
		name: 'sizeGib',
		type: 'number',
		default: 100,
		typeOptions: { minValue: 1, numberPrecision: 0 },
		description: 'Capacity of a disk volume in whole GiB',
		displayOptions: { show: { ...showOnly, type: ['disk'] } },
	},
];

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const name = requireNonEmpty(this, this.getNodeParameter('name', itemIndex), 'Name', itemIndex);
	const type = this.getNodeParameter('type', itemIndex, 'bucket') as 'bucket' | 'disk';

	const body: IDataObject = { name, type };
	if (type === 'disk') {
		body.size_gib = requireWholeNumber(
			this,
			this.getNodeParameter('sizeGib', itemIndex, 100),
			'Size (GiB)',
			itemIndex,
		);
	}

	const volume = (await daytonaApiRequest.call(
		this,
		'POST',
		API_ENDPOINTS.volume.create,
		body,
	)) as IDataObject;

	return [{ json: volume, pairedItem: { item: itemIndex } }];
}
