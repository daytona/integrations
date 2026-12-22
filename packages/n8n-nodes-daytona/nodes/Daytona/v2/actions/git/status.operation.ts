import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { TOOLBOX_ENDPOINTS } from '../../helpers/constants';
import { daytonaToolboxRequest } from '../../helpers/transport';
import { requireAbsolutePath, requireNonEmpty } from '../../helpers/utils';

const showOnly = { resource: ['git'], operation: ['status'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Sandbox ID',
		name: 'sandboxId',
		type: 'string',
		required: true,
		default: '',
		description: 'ID of the sandbox containing the Git repository',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/root/repo',
		description: 'Absolute path inside the sandbox to the Git repository',
		displayOptions: { show: showOnly },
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
	const path = requireAbsolutePath(
		this,
		this.getNodeParameter('path', itemIndex),
		'Path',
		itemIndex,
	);

	const response = (await daytonaToolboxRequest.call(
		this,
		sandboxId,
		'GET',
		TOOLBOX_ENDPOINTS.git.status,
		undefined,
		{ qs: { path }, retry: true },
	)) as IDataObject;

	return [
		{
			json: { sandbox_id: sandboxId, path, ...response },
			pairedItem: { item: itemIndex },
		},
	];
}
