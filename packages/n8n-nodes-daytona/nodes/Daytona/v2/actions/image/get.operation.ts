import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { daytonaApiRequest } from '../../helpers/transport';
import { requireNonEmpty } from '../../helpers/utils';

const showOnly = { resource: ['image'], operation: ['get'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Image Name or ID',
		name: 'imageId',
		type: 'string',
		required: true,
		default: '',
		description:
			'Name or <code>img_</code> ID of the image. A name resolves the project\u2019s own images; platform images are found by ID.',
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

	const image = (await daytonaApiRequest.call(
		this,
		'GET',
		API_ENDPOINTS.image.get(imageId),
		undefined,
		{ retry: true },
	)) as IDataObject;

	return [{ json: image, pairedItem: { item: itemIndex } }];
}
