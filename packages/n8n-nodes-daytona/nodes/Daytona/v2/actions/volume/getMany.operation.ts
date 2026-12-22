import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { MAX_PAGE_SIZE, searchPages } from '../../helpers/pagination';
import { requireWholeNumber } from '../../helpers/utils';

const showOnly = { resource: ['volume'], operation: ['getMany'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: { minValue: 1, maxValue: MAX_PAGE_SIZE, numberPrecision: 0 },
		description: 'Max number of results to return',
		displayOptions: { show: { ...showOnly, returnAll: [false] } },
	},
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		description:
			'Search results can lag a change by a moment; use Get for the current state of one volume',
		displayOptions: { show: showOnly },
		options: [
			{
				displayName: 'Name Prefix',
				name: 'namePrefix',
				type: 'string',
				default: '',
				description: 'Only volumes whose name starts with this text (case-sensitive)',
			},
			{
				displayName: 'Type',
				name: 'type',
				type: 'multiOptions',
				default: [],
				options: [
					{ name: 'Bucket', value: 'bucket' },
					{ name: 'Disk', value: 'disk' },
				],
			},
		],
	},
];

interface Filters {
	namePrefix?: string;
	type?: string[];
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const returnAll = this.getNodeParameter('returnAll', itemIndex, false) as boolean;
	const limit = returnAll
		? 0
		: requireWholeNumber(this, this.getNodeParameter('limit', itemIndex, 50), 'Limit', itemIndex, {
				max: MAX_PAGE_SIZE,
			});
	const filters = this.getNodeParameter('filters', itemIndex, {}) as Filters;

	const qs: IDataObject = {};
	if (filters.namePrefix?.trim()) qs.name_prefix = filters.namePrefix.trim();
	if (filters.type?.length) qs.type = filters.type.join(',');

	const volumes = await searchPages<IDataObject>(
		this,
		API_ENDPOINTS.volume.search,
		'volumes',
		qs,
		returnAll ? Number.MAX_SAFE_INTEGER : limit,
	);

	return volumes.map((volume) => ({ json: volume, pairedItem: { item: itemIndex } }));
}
