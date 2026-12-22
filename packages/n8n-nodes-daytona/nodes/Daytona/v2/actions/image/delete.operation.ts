import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { conflictMessage } from '../../helpers/sandbox';
import { daytonaApiRequest, toNodeApiError } from '../../helpers/transport';
import { requireNonEmpty } from '../../helpers/utils';

const showOnly = { resource: ['image'], operation: ['delete'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Image Name or ID',
		name: 'imageId',
		type: 'string',
		required: true,
		default: '',
		description: 'Name or <code>img_</code> ID of the image to delete',
		displayOptions: { show: showOnly },
	},
];

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const imageId = requireNonEmpty(
		this,
		this.getNodeParameter('imageId', itemIndex),
		'Image Name or ID',
		itemIndex,
	);

	try {
		await daytonaApiRequest.call(this, 'DELETE', API_ENDPOINTS.image.delete(imageId));
	} catch (error) {
		const conflict = conflictMessage(error);
		if (conflict === undefined) throw toNodeApiError(this, error);
		throw new NodeOperationError(
			this.getNode(),
			`Image "${imageId}" is still in use and cannot be deleted yet. Delete the sandboxes created from it first.`,
			{ itemIndex, description: conflict },
		);
	}

	return [{ json: { success: true, image_id: imageId }, pairedItem: { item: itemIndex } }];
}
