import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';

import { TOOLBOX_ENDPOINTS } from '../../helpers/constants';
import { daytonaToolboxRequest } from '../../helpers/transport';
import { requireAbsolutePath, requireNonEmpty } from '../../helpers/utils';

const showOnly = { resource: ['file'], operation: ['move'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Sandbox ID',
		name: 'sandboxId',
		type: 'string',
		required: true,
		default: '',
		description: 'ID of the sandbox containing the file or directory',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Source',
		name: 'source',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/root/old-name.txt',
		description: 'Absolute path of the file or directory to move',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Destination',
		name: 'destination',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/root/new-name.txt',
		description: 'Absolute destination path. Use a different name to rename in place.',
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
	const source = requireAbsolutePath(
		this,
		this.getNodeParameter('source', itemIndex),
		'Source',
		itemIndex,
	);
	const destination = requireAbsolutePath(
		this,
		this.getNodeParameter('destination', itemIndex),
		'Destination',
		itemIndex,
	);

	await daytonaToolboxRequest.call(
		this,
		sandboxId,
		'POST',
		TOOLBOX_ENDPOINTS.files.move,
		undefined,
		{ qs: { source, destination } },
	);

	return [
		{
			json: { success: true, sandbox_id: sandboxId, source, destination },
			pairedItem: { item: itemIndex },
		},
	];
}
