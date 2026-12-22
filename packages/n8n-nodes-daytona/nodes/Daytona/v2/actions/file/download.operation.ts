import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';

import { daytonaToolboxDownloadFile } from '../../helpers/transport';
import { requireAbsolutePath, requireNonEmpty, stringOr } from '../../helpers/utils';

const showOnly = { resource: ['file'], operation: ['download'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Sandbox ID',
		name: 'sandboxId',
		type: 'string',
		required: true,
		default: '',
		description: 'ID of the sandbox to download the file from',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Remote Path',
		name: 'remotePath',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/root/file.txt',
		description: 'Absolute path inside the sandbox to read the file from',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Output Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		description: 'Name of the binary field on the output item to attach the downloaded file to',
		displayOptions: { show: showOnly },
	},
];

function deriveFileName(remotePath: string, contentDisposition?: string): string {
	if (contentDisposition) {
		// Prefer the RFC 5987 extended field (`filename*=charset'lang'value`) when
		// present: it carries percent-encoded UTF-8 and must take precedence over
		// the ASCII `filename` fallback, otherwise Unicode names get clobbered.
		const extended = /filename\*=([^;]+)/i.exec(contentDisposition);
		if (extended?.[1]) {
			const raw = extended[1].trim().replace(/^["']|["']$/g, '');
			// Strip the `charset'lang'` prefix — the language subtag may be non-empty
			// (e.g. `UTF-8'en'...`) — leaving just the percent-encoded value.
			const encoded = /^[\w-]+'[^']*'(.*)$/.exec(raw)?.[1] ?? raw;
			try {
				return decodeURIComponent(encoded);
			} catch {
				return encoded;
			}
		}
		// Basic `filename=`: handle quoted values (which may legally contain `;`
		// and quoted-pair escapes like \") as well as bare unquoted tokens.
		const basic = /(?:^|;\s*)filename=(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^;]+))/i.exec(
			contentDisposition,
		);
		// Unescape quoted-pair sequences (\" -> ", \\ -> \) in the quoted forms
		// before decoding; the bare token ([3]) carries no escaping.
		const quoted = basic?.[1] ?? basic?.[2];
		const basicName = quoted !== undefined ? quoted.replace(/\\(.)/g, '$1') : basic?.[3]?.trim();
		// A plain `filename=` value is not percent-encoded (RFC 6266), so a name
		// with a literal `%41` stays as it is.
		if (basicName) return basicName;
	}
	const fromPath = remotePath.split('/').pop()?.trim();
	return fromPath && fromPath.length > 0 ? fromPath : 'download';
}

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

	const result = await daytonaToolboxDownloadFile.call(this, sandboxId, remotePath);
	const filename = deriveFileName(
		remotePath,
		result.headers['content-disposition'] as string | undefined,
	);

	const binaryData = await this.helpers.prepareBinaryData(result.buffer, filename, result.mimeType);

	return [
		{
			json: {
				success: true,
				sandbox_id: sandboxId,
				remote_path: remotePath,
				file_name: filename,
				mime_type: result.mimeType,
				size_bytes: result.buffer.length,
			},
			binary: {
				[binaryPropertyName]: binaryData,
			},
			pairedItem: { item: itemIndex },
		},
	];
}
