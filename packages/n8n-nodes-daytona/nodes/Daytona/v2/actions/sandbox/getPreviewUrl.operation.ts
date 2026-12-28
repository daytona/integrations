import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { daytonaApiRequest } from '../../helpers/transport';
import type { PreviewUrl, SignedPreviewUrl } from '../../helpers/types';
import { requireNonEmpty, requireSeconds, requireWholeNumber } from '../../helpers/utils';

const showOnly = { resource: ['sandbox'], operation: ['getPreviewUrl'] };

/** Longest signed preview link the API issues (7 days). */
const MAX_SIGNED_SECONDS = 604_800;

export const description: INodeProperties[] = [
	{
		displayName: 'Sandbox ID',
		name: 'sandboxId',
		type: 'string',
		required: true,
		default: '',
		description: 'ID of the sandbox to generate the preview URL for',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Port',
		name: 'port',
		type: 'number',
		required: true,
		default: 3000,
		typeOptions: { minValue: 1, maxValue: 65535 },
		description:
			'Port inside the sandbox. The server must listen on 0.0.0.0, not only on localhost.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'URL Type',
		name: 'urlType',
		type: 'options',
		default: 'signed',
		description:
			'A signed URL carries its own token and opens in any browser until it expires. A standard URL of a private port needs its token in the <code>x-daytona-preview-token</code> request header (a browser opens it after a Daytona sign-in); a port made public (Public Ports on Create) opens without a token or sign-in.',
		options: [
			{
				name: 'Signed',
				value: 'signed',
				description: 'Token embedded in the URL; expires after the chosen time',
			},
			{
				name: 'Standard',
				value: 'standard',
				description: 'Token returned separately; send it in the x-daytona-preview-token header',
			},
		],
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Expires In (Seconds)',
		name: 'expiresInSeconds',
		type: 'number',
		default: 3600,
		typeOptions: { minValue: 1, maxValue: MAX_SIGNED_SECONDS },
		description: 'How long the signed URL works (at most 7 days)',
		displayOptions: { show: { ...showOnly, urlType: ['signed'] } },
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
	const port = requireWholeNumber(this, this.getNodeParameter('port', itemIndex), 'Port', itemIndex, {
		max: 65535,
	});
	const urlType = this.getNodeParameter('urlType', itemIndex, 'signed') as 'signed' | 'standard';

	let response: PreviewUrl | SignedPreviewUrl;
	if (urlType === 'signed') {
		const expiresInSeconds = requireSeconds(
			this,
			this.getNodeParameter('expiresInSeconds', itemIndex, 3600),
			'Expires In (Seconds)',
			itemIndex,
			{ max: MAX_SIGNED_SECONDS },
		);
		response = (await daytonaApiRequest.call(
			this,
			'POST',
			API_ENDPOINTS.sandbox.signedPreviewUrl(sandboxId, port),
			{ expires_in_seconds: expiresInSeconds },
		)) as SignedPreviewUrl;
	} else {
		// Exposes the port privately first when it is not exposed yet.
		response = (await daytonaApiRequest.call(
			this,
			'POST',
			API_ENDPOINTS.sandbox.previewUrl(sandboxId, port),
		)) as PreviewUrl;
	}

	const json: IDataObject = { ...response, sandbox_id: sandboxId, port, url_type: urlType };
	return [{ json, pairedItem: { item: itemIndex } }];
}
