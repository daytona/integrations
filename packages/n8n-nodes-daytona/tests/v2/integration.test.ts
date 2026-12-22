/* eslint-disable @n8n/community-nodes/no-restricted-imports, no-console */
import type { IDataObject } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';
import { afterAll, describe, expect, it } from 'vitest';

import * as codeRunCode from '../../nodes/Daytona/v2/actions/code/runCode.operation';
import * as codeRunCommand from '../../nodes/Daytona/v2/actions/code/runCommand.operation';
import * as fileCreateFolder from '../../nodes/Daytona/v2/actions/file/createFolder.operation';
import * as fileDelete from '../../nodes/Daytona/v2/actions/file/delete.operation';
import * as fileDownload from '../../nodes/Daytona/v2/actions/file/download.operation';
import * as fileList from '../../nodes/Daytona/v2/actions/file/list.operation';
import * as fileMove from '../../nodes/Daytona/v2/actions/file/move.operation';
import * as fileUpload from '../../nodes/Daytona/v2/actions/file/upload.operation';
import * as gitAdd from '../../nodes/Daytona/v2/actions/git/add.operation';
import * as gitCheckout from '../../nodes/Daytona/v2/actions/git/checkout.operation';
import * as gitClone from '../../nodes/Daytona/v2/actions/git/clone.operation';
import * as gitCommit from '../../nodes/Daytona/v2/actions/git/commit.operation';
import * as gitStatus from '../../nodes/Daytona/v2/actions/git/status.operation';
import * as imageCreate from '../../nodes/Daytona/v2/actions/image/create.operation';
import * as imageDelete from '../../nodes/Daytona/v2/actions/image/delete.operation';
import * as imageGet from '../../nodes/Daytona/v2/actions/image/get.operation';
import * as imageGetMany from '../../nodes/Daytona/v2/actions/image/getMany.operation';
import * as sandboxCreate from '../../nodes/Daytona/v2/actions/sandbox/create.operation';
import * as sandboxDelete from '../../nodes/Daytona/v2/actions/sandbox/delete.operation';
import * as sandboxGet from '../../nodes/Daytona/v2/actions/sandbox/get.operation';
import * as sandboxGetMany from '../../nodes/Daytona/v2/actions/sandbox/getMany.operation';
import * as sandboxGetPreviewUrl from '../../nodes/Daytona/v2/actions/sandbox/getPreviewUrl.operation';
import * as sandboxPause from '../../nodes/Daytona/v2/actions/sandbox/pause.operation';
import * as sandboxResume from '../../nodes/Daytona/v2/actions/sandbox/resume.operation';
import * as sandboxStart from '../../nodes/Daytona/v2/actions/sandbox/start.operation';
import * as sandboxStop from '../../nodes/Daytona/v2/actions/sandbox/stop.operation';
import * as volumeCreate from '../../nodes/Daytona/v2/actions/volume/create.operation';
import * as volumeDelete from '../../nodes/Daytona/v2/actions/volume/delete.operation';
import * as volumeGet from '../../nodes/Daytona/v2/actions/volume/get.operation';
import { getImages } from '../../nodes/Daytona/v2/methods/loadOptions';
import { createMockExecuteContext, makeBinaryInput } from '../helpers/mock-execute';
import { getV2TestCredentials, shouldRunV2Integration } from '../helpers/test-config';

const credentials = getV2TestCredentials();
const RUN = `${Date.now().toString(36)}`;
const LABELS = {
	entry: [
		{ name: 'purpose', value: 'v2-migration-n8n' },
		{ name: 'run', value: RUN },
	],
};

type Op = {
	execute: (
		this: never,
		itemIndex: number,
	) => Promise<Array<{ json: IDataObject; binary?: IDataObject }>>;
};

async function run(
	op: unknown,
	parameters: Record<string, unknown>,
	extra: { inputBinary?: ReturnType<typeof makeBinaryInput> } = {},
) {
	const ctx = createMockExecuteContext({
		credentials: credentials!,
		parameters,
		typeVersion: 2,
		...extra,
	});
	return await (
		(op as Op).execute as unknown as (
			this: unknown,
			i: number,
		) => Promise<Array<{ json: IDataObject; binary?: Record<string, { data?: string }> }>>
	).call(ctx, 0);
}

async function json(op: unknown, parameters: Record<string, unknown>) {
	return (await run(op, parameters))[0].json;
}

describe.skipIf(!shouldRunV2Integration())('Daytona node v2 — live (Daytona v2 API)', () => {
	const ids: { sandboxes: string[]; images: string[]; volumes: string[] } = {
		sandboxes: [],
		images: [],
		volumes: [],
	};
	let sandboxId = '';

	afterAll(async () => {
		for (const id of ids.sandboxes) {
			try {
				await json(sandboxDelete, {
					sandboxId: id,
					waitUntilDeleted: true,
					waitTimeoutSeconds: 60,
				});
			} catch (error) {
				console.warn(`[cleanup] sandbox ${id}:`, (error as Error).message);
			}
		}
		for (const id of ids.images) {
			try {
				await json(imageDelete, { imageId: id });
			} catch (error) {
				console.warn(`[cleanup] image ${id}:`, (error as Error).message);
			}
		}
		for (const id of ids.volumes) {
			try {
				await json(volumeDelete, { volumeId: id });
			} catch (error) {
				console.warn(`[cleanup] volume ${id}:`, (error as Error).message);
			}
		}
		console.log(`[cleanup] ids: ${JSON.stringify(ids)}`);
	}, 300_000);

	it('Image picker lists ready platform images', async () => {
		const ctx = createMockExecuteContext({
			credentials: credentials!,
			parameters: {},
			typeVersion: 2,
		});
		const options = await getImages.call(ctx as never);
		expect(options[0]).toMatchObject({ name: '(Platform Default)', value: '' });
		expect(options.some((o) => String(o.name).startsWith('daytona-base'))).toBe(true);
	});

	it('Sandbox.Create — persistent, explicit lifetime, labels, env, public port', async () => {
		const out = await json(sandboxCreate, {
			image: '',
			registryImage: '',
			name: `n8n-v2-${RUN}`,
			persistent: true,
			lifetimeSeconds: 1800,
			waitUntilRunning: true,
			waitTimeoutSeconds: 120,
			additionalFields: {
				labels: LABELS,
				env: { entry: [{ name: 'FOO', value: 'from-create' }] },
				idleTimeoutMinutes: 15,
				publicPorts: '8081',
			},
		});
		sandboxId = out.id as string;
		ids.sandboxes.push(sandboxId);
		expect(out.status).toBe('running');
		expect(out.persistent).toBe(true);
		expect(out.access_token).toBeUndefined();
		const policy = out.lifecycle_policy as IDataObject;
		expect(policy.timeout_seconds).toBe(1800);
		expect(policy.on_timeout).toBe('stop');
		expect(policy.idle_expiry_seconds).toBe(900);
		const ports = out.public_ports as IDataObject[];
		expect(ports[0]).toMatchObject({ port: 8081, public: true });
	}, 300_000);

	it('Sandbox.Get and Sandbox.GetMany (labels filter, eventually consistent)', async () => {
		// A single read can lag a transition (it was seen answering `pending` right
		// after the long-poll saw `running`), so read until it catches up.
		let got = await json(sandboxGet, { sandboxId });
		for (let i = 0; i < 10 && got.status !== 'running'; i++) {
			await sleep(1000);
			got = await json(sandboxGet, { sandboxId });
		}
		expect(got.id).toBe(sandboxId);
		expect(got.status).toBe('running');

		let found = false;
		for (let i = 0; i < 10 && !found; i++) {
			const items = await run(sandboxGetMany, {
				returnAll: false,
				limit: 10,
				filters: { labels: LABELS },
			});
			found = items.some((item) => item.json.id === sandboxId);
			if (!found) await sleep(2000);
		}
		expect(found).toBe(true);
	});

	it('Code.RunCommand — stdout/stderr split, exit code, cwd, env, home is /root', async () => {
		const out = await json(codeRunCommand, {
			command: 'echo out; echo err >&2; echo "$FOO $BAR"; pwd; echo $HOME; exit 3',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: { cwd: '/tmp', env: { entry: [{ name: 'BAR', value: 'per-call' }] } },
		});
		expect(out.exit_code).toBe(3);
		expect(out.stdout).toBe('out\nfrom-create per-call\n/tmp\n/root\n');
		expect(out.stderr).toBe('err\n');
		expect(out.result).toContain('err\n');
		expect(out.reason).toBe('exited');
	});

	it('Code.RunCommand — a command past its timeout is killed and reported', async () => {
		await expect(
			json(codeRunCommand, {
				command: 'echo start; sleep 30',
				useEphemeralSandbox: false,
				sandboxId,
				additionalFields: { timeout: 2 },
			}),
		).rejects.toThrow(/did not finish within 2 s/);
	});

	it('Code.RunCode — python result, rich output, error, env session, javascript', async () => {
		const py = await json(codeRunCode, {
			code: 'import sys\nprint("hello", sys.version_info[0])\n40 + 2',
			language: 'python',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: { timeout: 120 },
		});
		expect(py.exit_code).toBe(0);
		expect(py.stdout).toBe('hello 3\n');
		expect(py.outputs).toEqual([{ type: 'execute_result', data: { 'text/plain': '42' } }]);
		expect(py.error).toBeNull();

		const err = await json(codeRunCode, {
			code: 'raise ValueError("boom")',
			language: 'python',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: {},
		});
		expect(err.exit_code).toBe(1);
		expect(err.error).toMatchObject({ name: 'ValueError', value: 'boom' });

		const env = await json(codeRunCode, {
			code: 'import os\nprint(os.environ.get("X"))',
			language: 'python',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: { env: { entry: [{ name: 'X', value: 'isolated' }] } },
		});
		expect(env.stdout).toBe('isolated\n');

		const js = await json(codeRunCode, {
			code: 'console.log("js", 1 + 1)',
			language: 'javascript',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: {},
		});
		expect(js.exit_code).toBe(0);
		expect(js.stdout).toBe('js 2\n');
	});

	it('File — upload, download, create folder, list, move, delete; relative paths rejected', async () => {
		const payload = `n8n-v2-${RUN}-héllo`;
		const up = await run(
			fileUpload,
			{ sandboxId, remotePath: '/root/n8n-v2/a.txt', binaryPropertyName: 'data' },
			{ inputBinary: makeBinaryInput(Buffer.from(payload), 'a.txt', 'text/plain') },
		);
		expect(up[0].json.size_bytes).toBe(Buffer.byteLength(payload));

		const down = await run(fileDownload, {
			sandboxId,
			remotePath: '/root/n8n-v2/a.txt',
			binaryPropertyName: 'data',
		});
		expect(Buffer.from(down[0].binary!.data!.data!, 'base64').toString('utf8')).toBe(payload);

		expect(
			(await json(fileCreateFolder, { sandboxId, path: '/root/n8n-v2/dir', mode: '0755' })).success,
		).toBe(true);
		await json(fileMove, {
			sandboxId,
			source: '/root/n8n-v2/a.txt',
			destination: '/root/n8n-v2/dir/b.txt',
		});
		const listed = await json(fileList, { sandboxId, path: '/root/n8n-v2/dir' });
		expect((listed.files as IDataObject[]).map((f) => f.name)).toEqual(['b.txt']);

		await expect(json(fileList, { sandboxId, path: 'n8n-v2' })).rejects.toThrow(
			/must be an absolute path/,
		);

		await json(fileDelete, { sandboxId, path: '/root/n8n-v2', recursive: true });
		const after = await json(fileList, { sandboxId, path: '/root' });
		expect((after.files as IDataObject[]).map((f) => f.name)).not.toContain('n8n-v2');
	});

	it('Git — clone, status, add, commit, checkout', async () => {
		await json(gitClone, {
			sandboxId,
			repositoryUrl: 'https://github.com/octocat/Hello-World.git',
			path: '/root/hello-world',
			additionalFields: {},
		});
		const status = await json(gitStatus, { sandboxId, path: '/root/hello-world' });
		expect(status.currentBranch).toBe('master');

		await json(codeRunCommand, {
			command: 'echo marker >> README && git checkout -q -b n8n-test && git checkout -q master',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: { cwd: '/root/hello-world' },
		});
		await json(gitAdd, { sandboxId, path: '/root/hello-world', files: 'README' });
		const commit = await json(gitCommit, {
			sandboxId,
			path: '/root/hello-world',
			message: 'test: n8n v2',
			author: 'Daytona n8n Test',
			email: 'test@daytona.io',
			additionalFields: {},
		});
		expect(commit.hash).toMatch(/^[0-9a-f]{40}$/);
		await json(gitCheckout, { sandboxId, path: '/root/hello-world', branch: 'n8n-test' });
		expect((await json(gitStatus, { sandboxId, path: '/root/hello-world' })).currentBranch).toBe(
			'n8n-test',
		);
	});

	it('Sandbox.GetPreviewUrl — standard (token header) and signed', async () => {
		await json(codeRunCommand, {
			command: 'nohup python3 -m http.server 8080 --bind 0.0.0.0 >/dev/null 2>&1 &',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: {},
		});
		await sleep(2000);

		const standard = await json(sandboxGetPreviewUrl, {
			sandboxId,
			port: 8080,
			urlType: 'standard',
		});
		expect(standard.url).toMatch(/^https:\/\/8080-/);
		const withToken = await fetch(standard.url as string, {
			headers: { 'x-daytona-preview-token': standard.token as string },
			redirect: 'manual',
		});
		expect(withToken.status).toBe(200);

		const signed = await json(sandboxGetPreviewUrl, {
			sandboxId,
			port: 8080,
			urlType: 'signed',
			expiresInSeconds: 120,
		});
		expect(signed.expires_at).toBeTypeOf('string');
		expect((await fetch(signed.url as string, { redirect: 'manual' })).status).toBe(200);
	});

	it('Sandbox lifecycle — stop, toolbox refused while stopped, start, pause, resume', async () => {
		expect((await json(sandboxStop, { sandboxId, waitUntilDone: true })).status).toBe('stopped');
		await expect(json(fileList, { sandboxId, path: '/root' })).rejects.toThrow(/not running/);
		expect((await json(sandboxStart, { sandboxId, waitUntilDone: true })).status).toBe('running');
		expect((await json(sandboxPause, { sandboxId, waitUntilDone: true })).status).toBe('paused');
		expect((await json(sandboxResume, { sandboxId, waitUntilDone: true })).status).toBe('running');
		const out = await json(codeRunCommand, {
			command: 'echo alive',
			useEphemeralSandbox: false,
			sandboxId,
			additionalFields: {},
		});
		expect(out.stdout).toBe('alive\n');
	}, 600_000);

	it('Sandbox.Create from a registry image (pulled first); Stop of a non-persistent sandbox is refused', async () => {
		const out = await json(sandboxCreate, {
			image: '',
			registryImage: 'python:3.12-slim',
			name: '',
			persistent: false,
			lifetimeSeconds: 600,
			waitUntilRunning: true,
			waitTimeoutSeconds: 180,
			additionalFields: { labels: LABELS },
		});
		ids.sandboxes.push(out.id as string);
		const image = out.image as IDataObject;
		expect(image.id).toMatch(/^img_/);
		// The pull resolves to a project-wide anonymous image that other runs may
		// share, so it is never deleted here (anonymous images expire when idle).
		expect((out.lifecycle_policy as IDataObject).on_timeout).toBe('delete');

		const py = await json(codeRunCommand, {
			command: 'python3 -c "import sys; print(sys.version_info[:2])"',
			useEphemeralSandbox: false,
			sandboxId: out.id,
			additionalFields: {},
		});
		expect(py.stdout).toBe('(3, 12)\n');

		await expect(json(sandboxStop, { sandboxId: out.id, waitUntilDone: true })).rejects.toThrow(
			/not persistent/,
		);

		const deleted = await json(sandboxDelete, { sandboxId: out.id, waitUntilDeleted: true });
		expect(deleted.status).toBe('deleted');
	}, 600_000);

	it('Code.RunCommand — ephemeral sandbox is created, used, and deleted', async () => {
		const out = await json(codeRunCommand, {
			command: 'id -un',
			useEphemeralSandbox: true,
			image: '',
			additionalFields: { waitTimeoutSeconds: 120 },
		});
		expect(out.stdout).toBe('root\n');
		expect(out.ephemeral).toBe(true);
		expect(out.cleanup_warning).toBeUndefined();
		ids.sandboxes.push(out.sandbox_id as string);
		let gone = await json(sandboxGet, { sandboxId: out.sandbox_id });
		for (let i = 0; i < 10 && !['deleting', 'deleted'].includes(gone.status as string); i++) {
			await sleep(1000);
			gone = await json(sandboxGet, { sandboxId: out.sandbox_id });
		}
		expect(['deleting', 'deleted']).toContain(gone.status);
	}, 300_000);

	it('Image — create from a Dockerfile, get, get many, delete', async () => {
		const name = `n8n-v2-img-${RUN}`;
		const created = await json(imageCreate, {
			source: 'dockerfile',
			dockerfile: 'FROM debian:trixie-slim\nRUN echo built > /built.txt\n',
			name,
			waitUntilReady: true,
			waitTimeoutSeconds: 600,
			additionalFields: {},
		});
		ids.images.push(created.id as string);
		expect(created.status).toBe('ready');
		expect((await json(imageGet, { imageId: name })).id).toBe(created.id);
		const many = await run(imageGetMany, { returnAll: false, limit: 10, filters: { q: name } });
		expect(Array.isArray(many)).toBe(true);
		expect((await json(imageDelete, { imageId: created.id })).success).toBe(true);
		ids.images.splice(ids.images.indexOf(created.id as string), 1);
	}, 900_000);

	it('Volume — create a bucket volume, get, delete', async () => {
		const created = await json(volumeCreate, { name: `n8n-v2-vol-${RUN}`, type: 'bucket' });
		ids.volumes.push(created.id as string);
		expect(created.type).toBe('bucket');
		expect((await json(volumeGet, { volumeId: created.id })).name).toBe(`n8n-v2-vol-${RUN}`);
		expect((await json(volumeDelete, { volumeId: created.id })).success).toBe(true);
		ids.volumes.splice(ids.volumes.indexOf(created.id as string), 1);
	});

	it('Sandbox.Delete — waits until deleted', async () => {
		const out = await json(sandboxDelete, { sandboxId, waitUntilDeleted: true });
		expect(out).toMatchObject({ success: true, sandbox_id: sandboxId, status: 'deleted' });
	});
});
