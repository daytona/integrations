import type { IDataObject, IExecuteFunctions, INodeProperties } from 'n8n-workflow';

import { createEphemeralSandbox, safeDeleteSandbox } from '../../helpers/sandbox';
import { requireNonEmpty, requireSeconds } from '../../helpers/utils';

/** Sandbox selection fields shared by Run Code and Run Command. */
export function sandboxFields(operation: string, noun: string): INodeProperties[] {
	const showOnly = { resource: ['code'], operation: [operation] };
	return [
		{
			displayName: 'Use Ephemeral Sandbox',
			name: 'useEphemeralSandbox',
			type: 'boolean',
			default: true,
			description: `Whether to create a temporary sandbox just for this ${noun}. It is deleted afterwards. Turn off to run inside an existing sandbox.`,
			displayOptions: { show: showOnly },
		},
		{
			displayName: 'Sandbox ID',
			name: 'sandboxId',
			type: 'string',
			required: true,
			default: '',
			description: `ID of the existing sandbox to run the ${noun} in`,
			displayOptions: { show: { ...showOnly, useEphemeralSandbox: [false] } },
		},
		{
			displayName: 'Image',
			name: 'image',
			type: 'string',
			default: '',
			placeholder: 'daytona-base or img_…',
			description:
				'Registered image name or ID for the ephemeral sandbox. Empty uses the platform default (<code>daytona-base</code>: Debian, Python 3.12, git, no Node.js).',
			displayOptions: { show: { ...showOnly, useEphemeralSandbox: [true] } },
		},
	];
}

export const timeoutFields: INodeProperties[] = [
	{
		displayName: 'Timeout (Seconds)',
		name: 'timeout',
		type: 'number',
		default: 60,
		typeOptions: { minValue: 1, maxValue: 3600 },
		description: 'Maximum time the execution may take',
	},
	{
		displayName: 'Wait Until Running Timeout (Seconds)',
		name: 'waitTimeoutSeconds',
		type: 'number',
		default: 120,
		typeOptions: { minValue: 1, maxValue: 600 },
		description: 'Maximum time to wait for an ephemeral sandbox to be running',
	},
];

/**
 * The run timeout (1-3600 s) and the ephemeral sandbox start timeout (1-600 s),
 * checked at run time: an expression can bypass the editor's bounds.
 */
export function readTimeouts(
	ctx: IExecuteFunctions,
	itemIndex: number,
	additional: { timeout?: unknown; waitTimeoutSeconds?: unknown },
): { timeoutSeconds: number; waitTimeoutSeconds: number } {
	return {
		timeoutSeconds: requireSeconds(ctx, additional.timeout ?? 60, 'Timeout (Seconds)', itemIndex, {
			max: 3600,
		}),
		waitTimeoutSeconds: requireSeconds(
			ctx,
			additional.waitTimeoutSeconds ?? 120,
			'Wait Until Running Timeout (Seconds)',
			itemIndex,
			{ max: 600 },
		),
	};
}

export interface TargetSandbox {
	sandboxId: string;
	ephemeral: boolean;
}

/**
 * Run `work` in the chosen sandbox: an existing one, or a non-persistent
 * sandbox created for this item and deleted in `finally`.
 */
export async function withTargetSandbox<T extends IDataObject>(
	ctx: IExecuteFunctions,
	itemIndex: number,
	{ timeoutSeconds, waitTimeoutSeconds }: { timeoutSeconds: number; waitTimeoutSeconds: number },
	work: (target: TargetSandbox) => Promise<T>,
): Promise<IDataObject> {
	const useEphemeral = ctx.getNodeParameter('useEphemeralSandbox', itemIndex, true) as boolean;
	if (!useEphemeral) {
		const sandboxId = requireNonEmpty(
			ctx,
			ctx.getNodeParameter('sandboxId', itemIndex),
			'Sandbox ID',
			itemIndex,
		);
		const result = await work({ sandboxId, ephemeral: false });
		return { ...result, sandbox_id: sandboxId, ephemeral: false };
	}

	const image = String(ctx.getNodeParameter('image', itemIndex, '') ?? '').trim();
	const sandbox = await createEphemeralSandbox.call(ctx, {
		image: image || undefined,
		startTimeoutMs: waitTimeoutSeconds * 1000,
		workTimeoutMs: timeoutSeconds * 1000,
	});
	let cleanup: { deleted: boolean; error?: string } | undefined;
	let result: T;
	try {
		result = await work({ sandboxId: sandbox.id, ephemeral: true });
	} finally {
		cleanup = await safeDeleteSandbox.call(ctx, sandbox.id, { wait: true });
	}
	return {
		...result,
		sandbox_id: sandbox.id,
		ephemeral: true,
		...(cleanup.deleted
			? {}
			: { cleanup_warning: `Failed to delete the ephemeral sandbox: ${cleanup.error}` }),
	};
}
