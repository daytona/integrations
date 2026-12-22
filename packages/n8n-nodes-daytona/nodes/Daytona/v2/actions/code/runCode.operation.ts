import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { TOOLBOX_ENDPOINTS } from '../../helpers/constants';
import { parseCodeFrames, runProcess } from '../../helpers/process';
import { daytonaToolboxRequest, getHttpStatus } from '../../helpers/transport';
import type { CreateProcessRequest, InterpreterSession } from '../../helpers/types';
import { fixedCollectionToObject } from '../../helpers/utils';
import { readTimeouts, sandboxFields, timeoutFields, withTargetSandbox } from './shared';

const showOnly = { resource: ['code'], operation: ['runCode'] };

export const description: INodeProperties[] = [
	{
		displayName: 'Code',
		name: 'code',
		type: 'string',
		required: true,
		default: '',
		typeOptions: { rows: 8 },
		description:
			'Code to execute in an interpreter (Jupyter-style: the value of the last expression is returned in Outputs)',
		displayOptions: { show: showOnly },
	},
	{
		displayName: 'Language',
		name: 'language',
		type: 'options',
		default: 'python',
		description:
			'Interpreter to run the code with. Python needs python3 in the image; JavaScript and TypeScript run on the built-in Deno kernel.',
		options: [
			{ name: 'JavaScript', value: 'javascript' },
			{ name: 'Python', value: 'python' },
			{ name: 'TypeScript', value: 'typescript' },
		],
		displayOptions: { show: showOnly },
	},
	...sandboxFields('runCode', 'code'),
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
				description:
					'Variables for this run. The code then runs in a fresh interpreter session that is deleted afterwards, so it does not see state from earlier runs.',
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
		],
	},
];

interface AdditionalFields {
	env?: { entry?: Array<{ name: string; value: string }> };
	timeout?: number;
	waitTimeoutSeconds?: number;
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const code = this.getNodeParameter('code', itemIndex) as string;
	if (typeof code !== 'string' || !code.trim()) {
		throw new NodeOperationError(this.getNode(), 'Code is required and cannot be empty.', {
			itemIndex,
		});
	}
	const language = this.getNodeParameter('language', itemIndex, 'python') as string;
	const additional = this.getNodeParameter('additionalFields', itemIndex, {}) as AdditionalFields;
	const { timeoutSeconds, waitTimeoutSeconds } = readTimeouts(this, itemIndex, additional);
	const env = fixedCollectionToObject(additional.env);

	const json = await withTargetSandbox(
		this,
		itemIndex,
		{ timeoutSeconds, waitTimeoutSeconds },
		async ({ sandboxId }) => {
			// The shared interpreter keeps the environment it started with, so a
			// run with its own variables gets a session of its own.
			let sessionId: string | undefined;
			if (env) {
				const session = (await daytonaToolboxRequest.call(
					this,
					sandboxId,
					'POST',
					TOOLBOX_ENDPOINTS.sessions,
					{ kernel: language, env },
				)) as InterpreterSession;
				sessionId = session.id;
			}

			let result: IDataObject;
			let sessionWarning: string | undefined;
			try {
				const request: CreateProcessRequest = { kind: 'code', code };
				if (sessionId) request.sessionId = sessionId;
				else request.language = language;

				const outcome = await runProcess(this, sandboxId, request, timeoutSeconds * 1000);
				const output = parseCodeFrames(outcome.frames);
				const reason = outcome.exit.reason;

				if (reason === 'failed') {
					throw new NodeOperationError(
						this.getNode(),
						`The ${language} interpreter did not run the code: ${
							output.setup.trim() || 'the sandbox reported no reason'
						}`,
						{ itemIndex },
					);
				}
				if (reason === 'lost') {
					throw new NodeOperationError(
						this.getNode(),
						'The code run was lost: the sandbox stopped, paused or restarted while it ran.',
						{ itemIndex },
					);
				}
				if (outcome.clientTimedOut || reason === 'timed_out') {
					throw new NodeOperationError(
						this.getNode(),
						`The code did not finish within ${timeoutSeconds} s and was interrupted.`,
						{ itemIndex, description: output.result.slice(-2000) || undefined },
					);
				}

				result = {
					exit_code: outcome.exit.exitCode ?? null,
					result: output.result,
					stdout: output.stdout,
					stderr: output.stderr,
					outputs: output.outputs as unknown as IDataObject[],
					error: output.error as unknown as IDataObject | null,
					reason: reason ?? null,
					process_id: outcome.processId,
				};
				if (outcome.truncated) result.truncated = true;
			} finally {
				if (sessionId) sessionWarning = await deleteSession(this, sandboxId, sessionId);
			}
			if (sessionWarning) result.session_cleanup_warning = sessionWarning;
			return result;
		},
	);

	return [{ json, pairedItem: { item: itemIndex } }];
}

/**
 * Delete the run's interpreter session (retried; a 404 means it is gone).
 * A failure is reported as a warning on the output instead of hiding the
 * run's result or error.
 */
async function deleteSession(
	ctx: IExecuteFunctions,
	sandboxId: string,
	sessionId: string,
): Promise<string | undefined> {
	try {
		await daytonaToolboxRequest.call(
			ctx,
			sandboxId,
			'DELETE',
			TOOLBOX_ENDPOINTS.session(sessionId),
			undefined,
			{ retry: true },
		);
		return undefined;
	} catch (error) {
		if (getHttpStatus(error) === 404) return undefined;
		return `Failed to delete interpreter session ${sessionId}: ${(error as Error).message}`;
	}
}
