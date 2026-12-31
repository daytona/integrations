import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { MAX_PAGE_SIZE, searchPages } from '../../helpers/pagination';
import { requireWholeNumber } from '../../helpers/utils';

const showOnly = { resource: ['image'], operation: ['getMany'] };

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
		displayOptions: { show: showOnly },
		options: [
			{
				displayName: 'Include',
				name: 'platform',
				type: 'options',
				default: 'false',
				description: 'Which images to list',
				options: [
					{ name: 'Platform and Project Images', value: 'any' },
					{ name: 'Platform Images Only', value: 'true' },
					{ name: 'Project Images Only', value: 'false' },
				],
			},
			{
				displayName: 'Name Prefix',
				name: 'namePrefix',
				type: 'string',
				default: '',
				description: 'Only images whose name starts with this text (case-sensitive)',
			},
			{
				displayName: 'Search',
				name: 'q',
				type: 'string',
				default: '',
				description: 'Free text matched against image names (or an exact image ID)',
			},
			{
				displayName: 'Sort Direction',
				name: 'order',
				type: 'options',
				default: 'desc',
				options: [
					{ name: 'Ascending', value: 'asc' },
					{ name: 'Descending', value: 'desc' },
				],
			},
			{
				displayName: 'Status',
				name: 'status',
				type: 'multiOptions',
				default: [],
				options: [
					{ name: 'Building', value: 'building' },
					{ name: 'Failed', value: 'failed' },
					{ name: 'Pending', value: 'pending' },
					{ name: 'Queued', value: 'queued' },
					{ name: 'Ready', value: 'ready' },
				],
				description: 'Only images in one of these build statuses',
			},
		],
	},
];

interface Filters {
	namePrefix?: string;
	order?: string;
	platform?: string;
	q?: string;
	status?: string[];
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
	if (filters.platform) qs.platform = filters.platform;
	if (filters.namePrefix?.trim()) qs.name_prefix = filters.namePrefix.trim();
	if (filters.q?.trim()) qs.q = filters.q.trim();
	if (filters.order) qs.order = filters.order;
	if (filters.status?.length) qs.status = filters.status.join(',');

	const images = await searchPages<IDataObject>(
		this,
		API_ENDPOINTS.image.search,
		'images',
		qs,
		returnAll ? Number.MAX_SAFE_INTEGER : limit,
	);

	return images.map((image) => ({ json: image, pairedItem: { item: itemIndex } }));
}
