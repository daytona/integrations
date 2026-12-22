import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { MAX_PAGE_SIZE, searchPages } from '../../helpers/pagination';
import { fixedCollectionToObject, requireWholeNumber } from '../../helpers/utils';

const showOnly = { resource: ['sandbox'], operation: ['getMany'] };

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
			'Search results can lag a change by a moment; use Get for the current state of one sandbox',
		displayOptions: { show: showOnly },
		options: [
			{
				displayName: 'Labels',
				name: 'labels',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				placeholder: 'Add Label',
				default: {},
				description: 'Only sandboxes that carry every one of these labels',
				options: [
					{
						name: 'entry',
						displayName: 'Label',
						values: [
							{ displayName: 'Key', name: 'name', type: 'string', default: '' },
							{ displayName: 'Value', name: 'value', type: 'string', default: '' },
						],
					},
				],
			},
			{
				displayName: 'Name Prefix',
				name: 'namePrefix',
				type: 'string',
				default: '',
				description: 'Only sandboxes whose name starts with this text (case-sensitive)',
			},
			{
				displayName: 'Status',
				name: 'status',
				type: 'multiOptions',
				default: [],
				description: 'Only sandboxes in one of these statuses',
				options: [
					{ name: 'Assigned', value: 'assigned' },
					{ name: 'Booting', value: 'booting' },
					{ name: 'Deleted', value: 'deleted' },
					{ name: 'Deleting', value: 'deleting' },
					{ name: 'Failed', value: 'failed' },
					{ name: 'Lost', value: 'lost' },
					{ name: 'Paused', value: 'paused' },
					{ name: 'Pausing', value: 'pausing' },
					{ name: 'Pending', value: 'pending' },
					{ name: 'Queued', value: 'queued' },
					{ name: 'Running', value: 'running' },
					{ name: 'Stopped', value: 'stopped' },
					{ name: 'Stopping', value: 'stopping' },
				],
			},
		],
	},
];

interface Filters {
	labels?: { entry?: Array<{ name: string; value: string }> };
	namePrefix?: string;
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
	const labels = fixedCollectionToObject(filters.labels);
	if (labels) qs.labels = JSON.stringify(labels);
	if (filters.namePrefix?.trim()) qs.name_prefix = filters.namePrefix.trim();
	if (filters.status?.length) qs.status = filters.status.join(',');

	const sandboxes = await searchPages<IDataObject>(
		this,
		API_ENDPOINTS.sandbox.search,
		'sandboxes',
		qs,
		returnAll ? Number.MAX_SAFE_INTEGER : limit,
	);

	return sandboxes.map((sandbox) => ({ json: sandbox, pairedItem: { item: itemIndex } }));
}
