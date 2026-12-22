import {
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeProperties,
	type INodeType,
	type INodeTypeDescription,
	type JsonObject,
} from 'n8n-workflow';

import * as codeRunCode from './v2/actions/code/runCode.operation';
import * as codeRunCommand from './v2/actions/code/runCommand.operation';
import * as fileCreateFolder from './v2/actions/file/createFolder.operation';
import * as fileDelete from './v2/actions/file/delete.operation';
import * as fileDownload from './v2/actions/file/download.operation';
import * as fileList from './v2/actions/file/list.operation';
import * as fileMove from './v2/actions/file/move.operation';
import * as fileUpload from './v2/actions/file/upload.operation';
import * as gitAdd from './v2/actions/git/add.operation';
import * as gitCheckout from './v2/actions/git/checkout.operation';
import * as gitClone from './v2/actions/git/clone.operation';
import * as gitCommit from './v2/actions/git/commit.operation';
import * as gitPull from './v2/actions/git/pull.operation';
import * as gitPush from './v2/actions/git/push.operation';
import * as gitStatus from './v2/actions/git/status.operation';
import * as imageCreate from './v2/actions/image/create.operation';
import * as imageDelete from './v2/actions/image/delete.operation';
import * as imageGet from './v2/actions/image/get.operation';
import * as imageGetMany from './v2/actions/image/getMany.operation';
import * as sandboxCreate from './v2/actions/sandbox/create.operation';
import * as sandboxDelete from './v2/actions/sandbox/delete.operation';
import * as sandboxGet from './v2/actions/sandbox/get.operation';
import * as sandboxGetMany from './v2/actions/sandbox/getMany.operation';
import * as sandboxGetPreviewUrl from './v2/actions/sandbox/getPreviewUrl.operation';
import * as sandboxPause from './v2/actions/sandbox/pause.operation';
import * as sandboxResume from './v2/actions/sandbox/resume.operation';
import * as sandboxStart from './v2/actions/sandbox/start.operation';
import * as sandboxStop from './v2/actions/sandbox/stop.operation';
import * as volumeCreate from './v2/actions/volume/create.operation';
import * as volumeDelete from './v2/actions/volume/delete.operation';
import * as volumeGet from './v2/actions/volume/get.operation';
import * as volumeGetMany from './v2/actions/volume/getMany.operation';
import { getImages } from './v2/methods/loadOptions';

interface Operation {
	description: INodeProperties[];
	execute: (this: IExecuteFunctions, itemIndex: number) => Promise<INodeExecutionData[]>;
}

const OPERATIONS: Record<string, Operation> = {
	'code.runCode': codeRunCode,
	'code.runCommand': codeRunCommand,
	'file.createFolder': fileCreateFolder,
	'file.delete': fileDelete,
	'file.download': fileDownload,
	'file.list': fileList,
	'file.move': fileMove,
	'file.upload': fileUpload,
	'git.add': gitAdd,
	'git.checkout': gitCheckout,
	'git.clone': gitClone,
	'git.commit': gitCommit,
	'git.pull': gitPull,
	'git.push': gitPush,
	'git.status': gitStatus,
	'image.create': imageCreate,
	'image.delete': imageDelete,
	'image.get': imageGet,
	'image.getMany': imageGetMany,
	'sandbox.create': sandboxCreate,
	'sandbox.delete': sandboxDelete,
	'sandbox.get': sandboxGet,
	'sandbox.getMany': sandboxGetMany,
	'sandbox.getPreviewUrl': sandboxGetPreviewUrl,
	'sandbox.pause': sandboxPause,
	'sandbox.resume': sandboxResume,
	'sandbox.start': sandboxStart,
	'sandbox.stop': sandboxStop,
	'volume.create': volumeCreate,
	'volume.delete': volumeDelete,
	'volume.get': volumeGet,
	'volume.getMany': volumeGetMany,
};

/** Node version 2: the Daytona v2 API (`https://api.daytona.com`). */
export class DaytonaV2 implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Daytona',
		name: 'daytona',
		icon: { light: 'file:daytona.svg', dark: 'file:daytona.dark.svg' },
		group: ['transform'],
		version: 2,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Manage Daytona sandboxes, images, and volumes; run code and shell commands; drive a full Git pipeline; and manage the sandbox filesystem',
		defaults: {
			name: 'Daytona',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'daytonaApi', required: true }],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Code',
						value: 'code',
					},
					{
						name: 'File',
						value: 'file',
					},
					{
						name: 'Git',
						value: 'git',
					},
					{
						name: 'Image',
						value: 'image',
					},
					{
						name: 'Sandbox',
						value: 'sandbox',
					},
					{
						name: 'Volume',
						value: 'volume',
					},
				],
				default: 'sandbox',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['code'] } },
				options: [
					{
						name: 'Run Code',
						value: 'runCode',
						action: 'Run code in a sandbox',
						description:
							'Execute Python, JavaScript, or TypeScript in an interpreter inside a sandbox. Optionally creates an ephemeral sandbox just for this execution.',
					},
					{
						name: 'Run Command',
						value: 'runCommand',
						action: 'Run a command in a sandbox',
						description:
							'Execute a shell command inside a sandbox. Optionally creates an ephemeral sandbox just for this execution.',
					},
				],
				default: 'runCode',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['file'] } },
				options: [
					{
						name: 'Create Folder',
						value: 'createFolder',
						action: 'Create a folder in a sandbox',
						description: 'Create a directory at an absolute path with Unix-style permissions',
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete a file or directory',
						description: 'Remove a file or directory; pass Recursive to remove non-empty folders',
					},
					{
						name: 'Download',
						value: 'download',
						action: 'Download a file from a sandbox',
						description: 'Read a file from a sandbox path and emit it as binary output',
					},
					{
						name: 'List',
						value: 'list',
						action: 'List files in a directory',
						description:
							'Return file metadata (name, path, size, mode, modification time, owner) for entries in a directory',
					},
					{
						name: 'Move',
						value: 'move',
						action: 'Move or rename a file or directory',
						description: 'Move or rename a path. Use a different name to rename in place.',
					},
					{
						name: 'Upload',
						value: 'upload',
						action: 'Upload a file to a sandbox',
						description: 'Send the input item\u2019s binary field to a sandbox path',
					},
				],
				default: 'upload',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['git'] } },
				options: [
					{
						name: 'Add',
						value: 'add',
						action: 'Stage files for the next commit',
						description: 'Stage one or more files in the working tree',
					},
					{
						name: 'Checkout',
						value: 'checkout',
						action: 'Switch to a branch',
						description: 'Switch the working tree to another branch',
					},
					{
						name: 'Clone',
						value: 'clone',
						action: 'Clone a git repository into a sandbox',
						description: 'Clone a git repository into a path inside the sandbox',
					},
					{
						name: 'Commit',
						value: 'commit',
						action: 'Create a commit from staged changes',
						description: 'Commit the currently-staged changes with an author/message',
					},
					{
						name: 'Pull',
						value: 'pull',
						action: 'Pull changes from the remote',
						description: 'Fast-forward the current branch from its upstream',
					},
					{
						name: 'Push',
						value: 'push',
						action: 'Push changes to the remote',
						description: 'Push local commits to the remote',
					},
					{
						name: 'Status',
						value: 'status',
						action: 'Show working tree status',
						description: 'Return current branch, ahead/behind counts, and per-file status',
					},
				],
				default: 'clone',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['image'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create an image',
						description:
							'Import a registry image or build a Dockerfile, optionally waiting until it is ready',
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete an image',
						description: 'Delete an image that no sandbox depends on',
					},
					{
						name: 'Get',
						value: 'get',
						action: 'Get an image',
						description: 'Retrieve a single image by name or ID',
					},
					{
						name: 'Get Many',
						value: 'getMany',
						action: 'Get many images',
						description: 'Search the project\u2019s (and optionally the platform\u2019s) images',
					},
				],
				default: 'getMany',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['sandbox'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create a sandbox',
						description: 'Create a new sandbox, optionally waiting until it is running',
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete a sandbox',
						description: 'Permanently delete a sandbox by ID',
					},
					{
						name: 'Get',
						value: 'get',
						action: 'Get a sandbox',
						description: 'Retrieve a single sandbox by ID',
					},
					{
						name: 'Get Many',
						value: 'getMany',
						action: 'Get many sandboxes',
						description: 'Search the sandboxes of the project',
					},
					{
						name: 'Get Preview URL',
						value: 'getPreviewUrl',
						action: 'Get a preview URL',
						description:
							'Generate a preview URL for a port inside a sandbox: signed, or with a token for a private port (a public port needs neither)',
					},
					{
						name: 'Pause',
						value: 'pause',
						action: 'Pause a sandbox',
						description: 'Pause a persistent sandbox, keeping its memory and disk',
					},
					{
						name: 'Resume',
						value: 'resume',
						action: 'Resume a sandbox',
						description: 'Resume a paused sandbox with its memory restored',
					},
					{
						name: 'Start',
						value: 'start',
						action: 'Start a sandbox',
						description: 'Boot a stopped or paused persistent sandbox from its disk',
					},
					{
						name: 'Stop',
						value: 'stop',
						action: 'Stop a sandbox',
						description: 'Stop a persistent sandbox, keeping its disk',
					},
				],
				default: 'getMany',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['volume'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create a volume',
						description: 'Create a bucket or disk volume',
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete a volume',
						description: 'Delete a volume by name or ID',
					},
					{
						name: 'Get',
						value: 'get',
						action: 'Get a volume',
						description: 'Retrieve a single volume by name or ID',
					},
					{
						name: 'Get Many',
						value: 'getMany',
						action: 'Get many volumes',
						description: 'Search the volumes of the project',
					},
				],
				default: 'getMany',
			},
			...Object.values(OPERATIONS).flatMap((operation) => operation.description),
		],
	};

	methods = {
		loadOptions: {
			getImages,
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			const resource = this.getNodeParameter('resource', i) as string;
			const operation = this.getNodeParameter('operation', i) as string;
			const opKey = `${resource}.${operation}`;

			try {
				const handler = OPERATIONS[opKey];
				if (!handler) {
					throw new NodeOperationError(this.getNode(), `Operation "${opKey}" is not supported.`, {
						itemIndex: i,
					});
				}
				returnData.push(...(await handler.execute.call(this, i)));
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				if (error instanceof NodeOperationError) {
					throw new NodeOperationError(this.getNode(), error, { itemIndex: i });
				}
				throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
