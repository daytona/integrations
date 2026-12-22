import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';

import { daytonaToolboxUploadFile } from '../../helpers/transport';
import { requireAbsolutePath, requireNonEmpty, stringOr } from '../../helpers/utils';

const showOnly = { resource: ['file'], operation: ['upload'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Sandbox ID',
		name: 'sandboxId',
		type: 'string',
		required: true,
		default: '',
		description: 'ID of the sandbox to upload the file into',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Remote Path',
		name: 'remotePath',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/root/file.txt',
		description:
			'Absolute path inside the sandbox where the file should be written. Sandboxes run as root by default, so the home directory is <code>/root</code>.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		description:
			'Name of the binary field on the input item containing the file to upload (e.g. "data" from a previous HTTP Request or Read Binary File node)',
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
	const remotePath = requireAbsolutePath(
		this,
		this.getNodeParameter('remotePath', itemIndex),
		'Remote Path',
		itemIndex,
	);
	const binaryPropertyName = stringOr(
		this.getNodeParameter('binaryPropertyName', itemIndex, 'data'),
		'data',
	);

	const binaryMeta = this.helpers.assertBinaryData(itemIndex, binaryPropertyName);
	const buffer = await this.helpers.getBinaryDataBuffer(itemIndex, binaryPropertyName);

	const filename = binaryMeta.fileName?.trim() || remotePath.split('/').pop()?.trim() || 'upload';
	const mimeType = binaryMeta.mimeType?.trim() || 'application/octet-stream';

	await daytonaToolboxUploadFile.call(this, sandboxId, remotePath, {
		buffer,
		filename,
		mimeType,
	});

	return [
		{
			json: {
				success: true,
				sandbox_id: sandboxId,
				remote_path: remotePath,
				file_name: filename,
				mime_type: mimeType,
				size_bytes: buffer.length,
			},
			pairedItem: { item: itemIndex },
		},
	];
}
