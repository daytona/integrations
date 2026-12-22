import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { collectOutput, runProcess } from '../../helpers/process';
import type { CreateProcessRequest } from '../../helpers/types';
import { fixedCollectionToObject } from '../../helpers/utils';
import { readTimeouts, sandboxFields, timeoutFields, withTargetSandbox } from './shared';

const showOnly = { resource: ['code'], operation: ['runCommand'] };

/** Extra client-side budget so the sandbox's own deadline ends the command first. */
const CLIENT_SLACK_MS = 10_000;

export const description: INodeProperties[] = [
	{
		displayName: 'Command',
		name: 'command',
		type: 'string',
		required: true,
		default: '',
		typeOptions: { rows: 3 },
		placeholder: 'ls -la /root',
		description: 'Shell command to execute inside the sandbox',
		displayOptions: { show: showOnly },
	},
	...sandboxFields('runCommand', 'command'),
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: { show: showOnly },
		options: [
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
							{ displayName: 'Name', name: 'name', type: 'string', default: '' },
							{ displayName: 'Value', name: 'value', type: 'string', default: '' },
						],
					},
				],
			},
			...timeoutFields,
			{
				displayName: 'Working Directory',
				name: 'cwd',
				type: 'string',
				default: '',
				placeholder: '/root',
				description:
					"Absolute directory to run the command in. Defaults to the sandbox user's home (<code>/root</code>).",
			},
		],
	},
];

interface AdditionalFields {
	cwd?: string;
	env?: { entry?: Array<{ name: string; value: string }> };
	timeout?: number;
	waitTimeoutSeconds?: number;
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const command = this.getNodeParameter('command', itemIndex) as string;
	if (typeof command !== 'string' || !command.trim()) {
		throw new NodeOperationError(this.getNode(), 'Command is required and cannot be empty.', {
			itemIndex,
		});
	}
	const additional = this.getNodeParameter('additionalFields', itemIndex, {}) as AdditionalFields;
	const { timeoutSeconds, waitTimeoutSeconds } = readTimeouts(this, itemIndex, additional);
	const cwd = additional.cwd?.trim() || undefined;
	if (cwd && !cwd.startsWith('/')) {
		throw new NodeOperationError(
			this.getNode(),
			`Working Directory must be an absolute path; got "${cwd}".`,
			{ itemIndex },
		);
	}

	const request: CreateProcessRequest = {
		kind: 'exec',
		shellCommand: command,
		timeoutMs: timeoutSeconds * 1000,
	};
	if (cwd) request.cwd = cwd;
	const env = fixedCollectionToObject(additional.env);
	if (env) request.env = env;

	const json = await withTargetSandbox(
		this,
		itemIndex,
		{ timeoutSeconds, waitTimeoutSeconds },
		async ({ sandboxId }) => {
			const outcome = await runProcess(
				this,
				sandboxId,
				request,
				timeoutSeconds * 1000 + CLIENT_SLACK_MS,
			);
			const output = collectOutput(outcome.frames);
			const reason = outcome.exit.reason;
			if (reason === 'timed_out') {
				throw new NodeOperationError(
					this.getNode(),
					`The command did not finish within ${timeoutSeconds} s and was killed.`,
					{ itemIndex, description: tail(output.result) },
				);
			}
			if (reason === 'failed' || reason === 'lost') {
				throw new NodeOperationError(
					this.getNode(),
					reason === 'lost'
						? 'The command was lost: the sandbox stopped, paused or restarted while it ran.'
						: 'The command could not be started.',
					{ itemIndex, description: tail(output.result) },
				);
			}
			const result: IDataObject = {
				exit_code: outcome.exit.exitCode ?? null,
				result: output.result,
				stdout: output.stdout,
				stderr: output.stderr,
				reason: reason ?? null,
				process_id: outcome.processId,
			};
			if (outcome.exit.signal) result.signal = outcome.exit.signal;
			if (outcome.truncated) result.truncated = true;
			return result;
		},
	);

	return [{ json, pairedItem: { item: itemIndex } }];
}

function tail(text: string, max = 2000): string | undefined {
	if (!text) return undefined;
	return text.length > max ? `…${text.slice(-max)}` : text;
}
