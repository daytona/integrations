import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { API_ENDPOINTS } from '../../helpers/constants';
import { waitForImageReady } from '../../helpers/sandbox';
import {
	daytonaApiRequest,
	getErrorBody,
	getHttpStatus,
	isTransientError,
	toNodeApiError,
} from '../../helpers/transport';
import type { AsyncOperation, Image } from '../../helpers/types';
import { requireSeconds, splitList } from '../../helpers/utils';

const showOnly = { resource: ['image'], operation: ['create'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Source',
		name: 'source',
		type: 'options',
		default: 'registry',
		options: [
			{
				name: 'Dockerfile',
				value: 'dockerfile',
				description: 'Build a self-contained Dockerfile (no COPY/ADD of local files)',
			},
			{
				name: 'Registry Image',
				value: 'registry',
				description: 'Import a public container registry image',
			},
		],
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Registry Image',
		name: 'registryImage',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'python:3.12-slim',
		description: 'Container registry reference to import',
		displayOptions: { show: { ...showOnly, source: ['registry'] } },
	},
	{
		displayName: 'Dockerfile',
		name: 'dockerfile',
		type: 'string',
		required: true,
		default: '',
		typeOptions: { rows: 8 },
		placeholder: 'FROM python:3.12-slim\nRUN pip install pandas',
		description: 'Dockerfile body to build',
		displayOptions: { show: { ...showOnly, source: ['dockerfile'] } },
	},
	{
		displayName: 'Name',
		name: 'name',
		type: 'string',
		default: '',
		placeholder: 'my-image',
		description:
			'Project-unique image name. Leave empty for an anonymous image, which is deleted after a period without sandbox creates.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Wait Until Ready',
		name: 'waitUntilReady',
		type: 'boolean',
		default: true,
		description:
			'Whether to wait until the image is ready to boot sandboxes. Recommended before creating sandboxes from it.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Wait Timeout (Seconds)',
		name: 'waitTimeoutSeconds',
		type: 'number',
		default: 600,
		typeOptions: { minValue: 1, maxValue: 3600 },
		description: 'Maximum time to wait for the image to be ready',
		displayOptions: { show: { ...showOnly, waitUntilReady: [true] } },
	},
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: { show: showOnly },
		options: [
			{
				displayName: 'CPU Architecture',
				name: 'cpuArch',
				type: 'options',
				default: 'amd64',
				options: [
					{ name: 'Amd64', value: 'amd64' },
					{ name: 'Arm64', value: 'arm64' },
				],
				description: 'Architecture to build or import for. Omitted uses the region default.',
			},
			{
				displayName: 'Entrypoint',
				name: 'entrypoint',
				type: 'string',
				default: '',
				placeholder: 'sleep,infinity',
				description:
					'Comma-separated entrypoint command and arguments, for a Registry Image source. The image is then built from <code>FROM &lt;image&gt;</code> plus this <code>ENTRYPOINT</code>.',
			},
			{
				displayName: 'Region',
				name: 'region',
				type: 'string',
				default: '',
				description: 'Home region of the image. Empty uses the project default.',
			},
		],
	},
];

interface AdditionalFields {
	cpuArch?: string;
	entrypoint?: string;
	region?: string;
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const source = this.getNodeParameter('source', itemIndex, 'registry') as
		| 'registry'
		| 'dockerfile';
	const name = String(this.getNodeParameter('name', itemIndex, '') ?? '').trim();
	const waitUntilReady = this.getNodeParameter('waitUntilReady', itemIndex, true) as boolean;
	const waitTimeoutSeconds = requireSeconds(
		this,
		this.getNodeParameter('waitTimeoutSeconds', itemIndex, 600),
		'Wait Timeout (Seconds)',
		itemIndex,
		{ max: 3600 },
	);
	const additional = this.getNodeParameter('additionalFields', itemIndex, {}) as AdditionalFields;

	const body: IDataObject = {};
	const entrypoint = splitList(additional.entrypoint);
	if (source === 'registry') {
		const ref = String(this.getNodeParameter('registryImage', itemIndex, '') ?? '').trim();
		if (!ref) {
			throw new NodeOperationError(this.getNode(), 'Registry Image is required.', { itemIndex });
		}
		if (entrypoint.length > 0) {
			body.dockerfile = `FROM ${ref}\nENTRYPOINT ${JSON.stringify(entrypoint)}\n`;
		} else {
			body.source = { type: 'registry', ref };
		}
	} else {
		const dockerfile = String(this.getNodeParameter('dockerfile', itemIndex, '') ?? '');
		if (!dockerfile.trim()) {
			throw new NodeOperationError(this.getNode(), 'Dockerfile is required.', { itemIndex });
		}
		if (entrypoint.length > 0) {
			throw new NodeOperationError(
				this.getNode(),
				'Entrypoint applies to a Registry Image source; put ENTRYPOINT in the Dockerfile instead.',
				{ itemIndex },
			);
		}
		body.dockerfile = dockerfile;
	}
	if (name) body.name = name;
	if (additional.region?.trim()) body.region_id = additional.region.trim();
	if (additional.cpuArch) body.cpu_arch = additional.cpuArch;

	// An anonymous registry import of the same reference returns the same
	// image, so it is safe to retry. A named create is not retried blindly: after
	// a transient failure the name is looked up, since the create may have landed.
	const startedAt = Date.now();
	let imageId: string;
	try {
		const accepted = (await daytonaApiRequest.call(this, 'POST', API_ENDPOINTS.image.create, body, {
			retry: !name && body.source !== undefined,
		})) as AsyncOperation;
		imageId = accepted.id;
	} catch (error) {
		if (name && getHttpStatus(error) === 409 && getErrorBody(error)?.code === 'IMAGE_NAME_TAKEN') {
			throw new NodeOperationError(
				this.getNode(),
				`An image named "${name}" already exists in this project. Pick another name, or delete it first.`,
				{ itemIndex },
			);
		}
		const landed =
			name && isTransientError(error)
				? await findRecentImage.call(this, name, startedAt)
				: undefined;
		if (!landed) throw toNodeApiError(this, error);
		imageId = landed.id;
	}

	const image = waitUntilReady
		? await waitForImageReady.call(this, imageId, { timeoutMs: waitTimeoutSeconds * 1000 })
		: ((await daytonaApiRequest.call(this, 'GET', API_ENDPOINTS.image.get(imageId), undefined, {
				qs: { id_only: true },
				retry: true,
			})) as Image);

	return [{ json: image as IDataObject, pairedItem: { item: itemIndex } }];
}

/** The image named `name` when it was created by this request (not before it). */
async function findRecentImage(
	this: IExecuteFunctions,
	name: string,
	startedAt: number,
): Promise<Image | undefined> {
	try {
		const image = (await daytonaApiRequest.call(
			this,
			'GET',
			API_ENDPOINTS.image.get(name),
			undefined,
			{
				retry: true,
			},
		)) as Image;
		const createdAt = image.created_at ? Date.parse(image.created_at) : NaN;
		// Allow for clock skew between this machine and the API.
		return Number.isFinite(createdAt) && createdAt >= startedAt - 60_000 ? image : undefined;
	} catch {
		return undefined;
	}
}
