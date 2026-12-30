import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import {
	API_ENDPOINTS,
	MAX_LIFETIME_SECONDS,
	MAX_QUEUE_TIMEOUT_SECONDS,
} from '../../helpers/constants';
import {
	buildCreateSandboxBody,
	createSandbox,
	pullRegistryImage,
	waitForSandboxStatus,
} from '../../helpers/sandbox';
import { daytonaApiRequest } from '../../helpers/transport';
import type { Sandbox, SandboxPort, VolumeMountRequest } from '../../helpers/types';
import {
	fixedCollectionToObject,
	parsePorts,
	requireSeconds,
	splitList,
} from '../../helpers/utils';

const showOnly = { resource: ['sandbox'], operation: ['create'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Image Name or ID',
		name: 'image',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getImages' },
		default: '',
		description:
			'Registered image to boot the sandbox from. Leave at <em>(Platform Default)</em> for <code>daytona-base</code> (Debian, Python 3.12, git) or to use Registry Image. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Registry Image',
		name: 'registryImage',
		type: 'string',
		default: '',
		placeholder: 'python:3.12-slim',
		description:
			'Container registry reference (for example <code>python:3.12-slim</code>). Used only when Image is empty: it is registered as an image first (an existing registration of the same reference is reused), then the sandbox boots from it.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Name',
		name: 'name',
		type: 'string',
		default: '',
		description: 'Optional sandbox name. A name is generated when empty.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Persistent',
		name: 'persistent',
		type: 'boolean',
		default: false,
		description:
			'Whether the sandbox keeps its disk across stop/start and its memory across pause/resume. Stop, Start, Pause and Resume need a persistent sandbox. A non-persistent sandbox is deleted at the end of its lifetime; a persistent one is stopped.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Lifetime (Seconds)',
		name: 'lifetimeSeconds',
		type: 'number',
		default: 3600,
		typeOptions: { minValue: 1, maxValue: MAX_LIFETIME_SECONDS },
		description:
			'Seconds until the sandbox is deleted (non-persistent) or stopped (persistent), regardless of activity. At most 86400 (24 hours, the plan maximum); the timer restarts on every start.',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Wait Until Running',
		name: 'waitUntilRunning',
		type: 'boolean',
		default: true,
		description: 'Whether to wait until the sandbox is running before returning',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Wait Timeout (Seconds)',
		name: 'waitTimeoutSeconds',
		type: 'number',
		default: 120,
		typeOptions: { minValue: 1, maxValue: 3600 },
		description: 'Maximum time to wait for the sandbox to be running',
		displayOptions: { show: { ...showOnly, waitUntilRunning: [true] } },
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
				displayName: 'CPU (Cores)',
				name: 'cpu',
				type: 'number',
				default: 0,
				typeOptions: { minValue: 0, numberPrecision: 1 },
				description: 'Reserved CPU in cores (1 core = 2 vCPUs). 0 uses the default.',
			},
			{
				displayName: 'Disk (GiB)',
				name: 'disk',
				type: 'number',
				default: 0,
				typeOptions: { minValue: 0 },
				description: 'Writable disk in GiB. 0 uses the default.',
			},
			{
				displayName: 'Environment Variables',
				name: 'env',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				placeholder: 'Add Environment Variable',
				default: {},
				options: [
					{
						name: 'entry',
						displayName: 'Variable',
						values: [
							{
								displayName: 'Name',
								name: 'name',
								type: 'string',
								default: '',
								description: 'Name of the environment variable',
							},
							{
								displayName: 'Value',
								name: 'value',
								type: 'string',
								default: '',
								description: 'Value of the environment variable',
							},
						],
					},
				],
			},
			{
				displayName: 'Idle Timeout (Minutes)',
				name: 'idleTimeoutMinutes',
				type: 'number',
				default: 0,
				typeOptions: { minValue: 0 },
				description:
					'Minutes without activity before the sandbox is stopped (persistent) or deleted (non-persistent). 0 disables it; the minimum is 1.',
			},
			{
				displayName: 'Image Ready Timeout (Seconds)',
				name: 'imageTimeoutSeconds',
				type: 'number',
				default: 600,
				typeOptions: { minValue: 1, maxValue: 3600 },
				description: 'Maximum time to wait for a Registry Image to be registered and ready',
			},
			{
				displayName: 'Labels',
				name: 'labels',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				placeholder: 'Add Label',
				default: {},
				options: [
					{
						name: 'entry',
						displayName: 'Label',
						values: [
							{
								displayName: 'Key',
								name: 'name',
								type: 'string',
								default: '',
							},
							{
								displayName: 'Value',
								name: 'value',
								type: 'string',
								default: '',
							},
						],
					},
				],
			},
			{
				displayName: 'Memory (GiB)',
				name: 'memory',
				type: 'number',
				default: 0,
				typeOptions: { minValue: 0, numberPrecision: 1 },
				description: 'Reserved memory in GiB. 0 uses the default.',
			},
			{
				displayName: 'Network Allow CIDRs',
				name: 'networkAllowCidrs',
				type: 'string',
				default: '',
				placeholder: '208.80.154.232/32,10.0.0.0/8',
				description:
					'Comma-separated IPv4 addresses or CIDR ranges the sandbox may reach; everything else is blocked',
			},
			{
				displayName: 'Network Allow Domains',
				name: 'networkAllowDomains',
				type: 'string',
				default: '',
				placeholder: 'pypi.org,*.github.com',
				description:
					'Comma-separated hostnames (or <code>*.</code> wildcards) the sandbox may reach; everything else is blocked',
			},
			{
				displayName: 'Network Block All',
				name: 'networkBlockAll',
				type: 'boolean',
				default: false,
				description: 'Whether to block all outbound traffic except the allowed CIDRs and domains',
			},
			{
				displayName: 'Public Ports',
				name: 'publicPorts',
				type: 'string',
				default: '',
				placeholder: '3000,8080',
				description:
					'Comma-separated ports whose preview URLs open without a token, exposed once the sandbox is running (the node waits for it). Other ports stay private: use Get Preview URL for a token or a signed URL.',
			},
			{
				displayName: 'Queue Timeout (Seconds)',
				name: 'queueTimeoutSeconds',
				type: 'number',
				default: 0,
				typeOptions: { minValue: 0, maxValue: MAX_QUEUE_TIMEOUT_SECONDS },
				description:
					'Maximum time Daytona takes to find capacity for the sandbox and boot it before the create fails. 0 uses the platform default (up to 24 hours). Wait Timeout only limits how long this node waits: the create goes on after it.',
			},
			{
				displayName: 'Region',
				name: 'region',
				type: 'string',
				default: '',
				placeholder: 'us',
				description:
					'Region to create the sandbox in (for example <code>us</code>, <code>eu</code> or <code>earth</code> for anywhere). Empty uses the project default.',
			},
			{
				displayName: 'User',
				name: 'user',
				type: 'string',
				default: '',
				description:
					'Default operating-system user. Empty uses the image default (root, home /root).',
			},
			{
				displayName: 'Volume Mounts',
				name: 'volumes',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				placeholder: 'Add Volume Mount',
				default: {},
				description: 'Volumes to mount. Create volumes with the Volume resource first.',
				options: [
					{
						name: 'entry',
						displayName: 'Volume Mount',
						values: [
							{
								displayName: 'Volume Name or ID',
								name: 'volume',
								type: 'string',
								default: '',
								description: 'Volume name or <code>vol_</code> ID',
							},
							{
								displayName: 'Mount Path',
								name: 'mountPath',
								type: 'string',
								default: '',
								placeholder: '/root/data',
								description: 'Absolute path inside the sandbox where the volume is mounted',
							},
							{
								displayName: 'Subpath',
								name: 'subpath',
								type: 'string',
								default: '',
								description:
									'Optional subdirectory (disk) or key prefix (bucket) of the volume to mount',
							},
							{
								displayName: 'Read Only',
								name: 'readOnly',
								type: 'boolean',
								default: false,
								description: 'Whether to mount without write access (bucket volumes only)',
							},
						],
					},
				],
			},
		],
	},
];

interface AdditionalFields {
	cpu?: number;
	disk?: number;
	env?: { entry?: Array<{ name: string; value: string }> };
	idleTimeoutMinutes?: number;
	imageTimeoutSeconds?: number;
	labels?: { entry?: Array<{ name: string; value: string }> };
	memory?: number;
	networkAllowCidrs?: string;
	networkAllowDomains?: string;
	networkBlockAll?: boolean;
	publicPorts?: string;
	queueTimeoutSeconds?: number;
	region?: string;
	user?: string;
	volumes?: {
		entry?: Array<{ volume?: string; mountPath?: string; subpath?: string; readOnly?: boolean }>;
	};
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const image = String(this.getNodeParameter('image', itemIndex, '') ?? '').trim();
	const registryImage = String(this.getNodeParameter('registryImage', itemIndex, '') ?? '').trim();
	const name = String(this.getNodeParameter('name', itemIndex, '') ?? '').trim();
	const persistent = this.getNodeParameter('persistent', itemIndex, false) as boolean;
	const lifetimeSeconds = requireSeconds(
		this,
		this.getNodeParameter('lifetimeSeconds', itemIndex, 3600),
		'Lifetime (Seconds)',
		itemIndex,
		{ max: MAX_LIFETIME_SECONDS },
	);
	const waitUntilRunning = this.getNodeParameter('waitUntilRunning', itemIndex, true) as boolean;
	const waitTimeoutSeconds = requireSeconds(
		this,
		this.getNodeParameter('waitTimeoutSeconds', itemIndex, 120),
		'Wait Timeout (Seconds)',
		itemIndex,
		{ max: 3600 },
	);
	const additional = this.getNodeParameter('additionalFields', itemIndex, {}) as AdditionalFields;

	const publicPorts = parsePorts(this, additional.publicPorts, 'Public Ports', itemIndex);

	const createTimeoutSeconds = requireSeconds(
		this,
		additional.queueTimeoutSeconds ?? 0,
		'Queue Timeout (Seconds)',
		itemIndex,
		{ min: 0, max: MAX_QUEUE_TIMEOUT_SECONDS },
	);

	const volumes: VolumeMountRequest[] = [];
	for (const entry of additional.volumes?.entry ?? []) {
		const volume = entry.volume?.trim();
		const mountPath = entry.mountPath?.trim();
		if (!volume && !mountPath) continue;
		if (!volume || !mountPath?.startsWith('/')) {
			throw new NodeOperationError(
				this.getNode(),
				'Each volume mount needs a volume name or ID and an absolute mount path.',
				{ itemIndex },
			);
		}
		const mount: VolumeMountRequest = { volume, mount_path: mountPath };
		if (entry.subpath?.trim()) mount.subpath = entry.subpath.trim();
		if (entry.readOnly) mount.read_only = true;
		volumes.push(mount);
	}

	const region = additional.region?.trim() || undefined;
	let imageRef = image || undefined;
	if (!imageRef && registryImage) {
		const pulled = await pullRegistryImage.call(this, registryImage, {
			timeoutMs:
				requireSeconds(
					this,
					additional.imageTimeoutSeconds ?? 600,
					'Image Ready Timeout (Seconds)',
					itemIndex,
					{ max: 3600 },
				) * 1000,
			region,
		});
		imageRef = pulled.id;
	}

	const body = buildCreateSandboxBody({
		image: imageRef,
		name: name || undefined,
		persistent,
		lifetimeSeconds,
		idleTimeoutMinutes: additional.idleTimeoutMinutes,
		cpu: additional.cpu,
		memoryGiB: additional.memory,
		diskGiB: additional.disk,
		env: fixedCollectionToObject(additional.env),
		labels: fixedCollectionToObject(additional.labels),
		region,
		user: additional.user?.trim() || undefined,
		networkBlockAll: additional.networkBlockAll,
		networkAllowCidrs: splitList(additional.networkAllowCidrs),
		networkAllowDomains: splitList(additional.networkAllowDomains),
		volumes,
		createTimeoutSeconds,
	});

	const created = await createSandbox.call(this, body);

	let sandbox: Sandbox = created;
	// Ports are exposed on a running sandbox, so public ports imply the wait.
	if ((waitUntilRunning || publicPorts.length > 0) && created.status !== 'running') {
		sandbox = await waitForSandboxStatus.call(this, created.id, 'running', {
			timeoutMs: waitTimeoutSeconds * 1000,
		});
	}

	const json = { ...sandbox } as IDataObject;
	if (publicPorts.length > 0) {
		const ports: SandboxPort[] = [];
		for (const port of publicPorts) {
			ports.push(
				(await daytonaApiRequest.call(
					this,
					'PUT',
					API_ENDPOINTS.sandbox.port(created.id, port),
					{ public: true },
					{ retry: true },
				)) as SandboxPort,
			);
		}
		json.public_ports = ports as unknown as IDataObject[];
	}

	return [{ json, pairedItem: { item: itemIndex } }];
}
