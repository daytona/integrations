import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import * as codeRunCode from '../../nodes/Daytona/v2/actions/code/runCode.operation';
import * as codeRunCommand from '../../nodes/Daytona/v2/actions/code/runCommand.operation';
import * as fileDownload from '../../nodes/Daytona/v2/actions/file/download.operation';
import * as fileList from '../../nodes/Daytona/v2/actions/file/list.operation';
import * as fileUpload from '../../nodes/Daytona/v2/actions/file/upload.operation';
import * as gitCommit from '../../nodes/Daytona/v2/actions/git/commit.operation';
import * as gitPull from '../../nodes/Daytona/v2/actions/git/pull.operation';
import * as gitPush from '../../nodes/Daytona/v2/actions/git/push.operation';
import * as imageGetMany from '../../nodes/Daytona/v2/actions/image/getMany.operation';
import * as imageCreate from '../../nodes/Daytona/v2/actions/image/create.operation';
import * as sandboxCreate from '../../nodes/Daytona/v2/actions/sandbox/create.operation';
import * as sandboxDelete from '../../nodes/Daytona/v2/actions/sandbox/delete.operation';
import * as sandboxGetMany from '../../nodes/Daytona/v2/actions/sandbox/getMany.operation';
import * as sandboxGetPreviewUrl from '../../nodes/Daytona/v2/actions/sandbox/getPreviewUrl.operation';
import * as sandboxPause from '../../nodes/Daytona/v2/actions/sandbox/pause.operation';
import * as sandboxResume from '../../nodes/Daytona/v2/actions/sandbox/resume.operation';
import * as sandboxStart from '../../nodes/Daytona/v2/actions/sandbox/start.operation';
import * as sandboxStop from '../../nodes/Daytona/v2/actions/sandbox/stop.operation';
import * as volumeDelete from '../../nodes/Daytona/v2/actions/volume/delete.operation';
import { DaytonaV2 } from '../../nodes/Daytona/DaytonaV2.node';
import { getImages } from '../../nodes/Daytona/v2/methods/loadOptions';
import {
	API,
	TOOLBOX,
	createFakeContext,
	fixture,
	recorded,
	runningSandboxRoute,
	type FakeRoute,
} from '../helpers/fake-api';
import { makeBinaryInput } from '../helpers/mock-execute';

type Execute = (this: IExecuteFunctions, itemIndex: number) => Promise<INodeExecutionData[]>;

async function exec(
	op: { execute: Execute },
	parameters: Record<string, unknown>,
	routes: FakeRoute[],
	extra = {},
) {
	const fake = createFakeContext({ parameters, routes, ...extra });
	const result = await op.execute.call(fake.ctx, 0);
	return { json: result[0]?.json as IDataObject, result, calls: fake.calls };
}

const SBX = 'sbx_test';
const running = { ...fixture('sandboxRunning'), id: SBX, toolbox_proxy_url: TOOLBOX };

describe('Sandbox.Create', () => {
	const createParams = {
		image: '',
		registryImage: '',
		name: 'n8n-v2',
		persistent: true,
		lifetimeSeconds: 1800,
		waitUntilRunning: true,
		waitTimeoutSeconds: 120,
		additionalFields: {
			labels: { entry: [{ name: 'purpose', value: 'test' }] },
			env: { entry: [{ name: 'FOO', value: 'bar' }] },
			idleTimeoutMinutes: 15,
			publicPorts: '8081',
		},
	};

	it('posts the v2 body with an idempotency key, long-polls until running, exposes public ports', async () => {
		const { json, calls } = await exec(sandboxCreate, createParams, [
			{
				method: 'POST',
				path: `${API}/sandboxes`,
				reply: { status: 202, body: { ...fixture('createSandbox'), id: SBX } },
			},
			{ method: 'GET', path: `${API}/sandboxes/${SBX}`, reply: { status: 200, body: running } },
			{
				method: 'PUT',
				path: `${API}/sandboxes/${SBX}/ports/8081`,
				reply: { status: 201, body: fixture('publicPort') },
			},
		]);

		const [create, wait, port] = calls;
		const body = create.body as IDataObject;
		expect(body).toMatchObject({
			name: 'n8n-v2',
			persistent: true,
			lifecycle_policy: {
				timeout_seconds: 1800,
				on_timeout: 'stop',
				idle_expiry_seconds: 900,
				on_idle_timeout: 'stop',
			},
			env: { FOO: 'bar' },
			labels: { purpose: 'test' },
			wait_seconds: 0,
		});
		expect(body).not.toHaveProperty('image');
		expect(create.headers['Idempotency-Key']).toBe(body.idempotency_key);
		expect(wait.qs).toEqual({ wait_exact: 'running', timeout_ms: 60_000 });
		expect(wait.timeout).toBeGreaterThan(60_000);
		expect(port.body).toEqual({ public: true });
		expect(json.status).toBe('running');
		expect(json).not.toHaveProperty('access_token');
		expect(json.public_ports).toEqual([fixture('publicPort')]);
	});

	it('retries a 5xx and a dropped connection with the same idempotency key', async () => {
		const { calls } = await exec(sandboxCreate, { ...createParams, additionalFields: {} }, [
			{
				method: 'POST',
				path: `${API}/sandboxes`,
				times: 1,
				reply: { status: 502, body: { code: 'BAD_GATEWAY', message: 'bad gateway' } },
			},
			{ method: 'POST', path: `${API}/sandboxes`, times: 1, reply: { networkError: 'ECONNRESET' } },
			{
				method: 'POST',
				path: `${API}/sandboxes`,
				reply: { status: 202, body: { ...fixture('createSandbox'), id: SBX } },
			},
			{ method: 'GET', path: `${API}/sandboxes/${SBX}`, reply: { status: 200, body: running } },
		]);
		const posts = calls.filter((c) => c.method === 'POST');
		expect(posts).toHaveLength(3);
		const keys = posts.map((c) => (c.body as IDataObject).idempotency_key);
		expect(new Set(keys).size).toBe(1);
		expect(new Set(posts.map((c) => c.headers['Idempotency-Key'])).size).toBe(1);
	}, 20_000);

	it('does not retry a 4xx', async () => {
		await expect(
			exec(sandboxCreate, { ...createParams, additionalFields: {} }, [
				{
					method: 'POST',
					path: `${API}/sandboxes`,
					reply: {
						status: 400,
						body: {
							code: 'BAD_REQUEST',
							message:
								"bad request: timeout_seconds (90000) exceeds the organization's plan maximum (86400)",
							source: 'DAYTONA_API',
						},
					},
				},
			]),
		).rejects.toThrow(/BAD_REQUEST: bad request: timeout_seconds/);
	});

	it('keeps waiting through a lagging read, then returns the running sandbox', async () => {
		let reads = 0;
		const { json, calls } = await exec(sandboxCreate, { ...createParams, additionalFields: {} }, [
			{
				method: 'POST',
				path: `${API}/sandboxes`,
				reply: { status: 202, body: { ...fixture('createSandbox'), id: SBX } },
			},
			{
				method: 'GET',
				path: `${API}/sandboxes/${SBX}`,
				reply: () => ({
					status: 200,
					body: ++reads === 1 ? { ...running, status: 'booting' } : running,
				}),
			},
		]);
		expect(json.status).toBe('running');
		expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
	});

	it('fails fast when the sandbox reaches a terminal status', async () => {
		await expect(
			exec(sandboxCreate, { ...createParams, additionalFields: {} }, [
				{
					method: 'POST',
					path: `${API}/sandboxes`,
					reply: { status: 202, body: { ...fixture('createSandbox'), id: SBX } },
				},
				{
					method: 'GET',
					path: `${API}/sandboxes/${SBX}`,
					reply: { status: 200, body: { ...running, status: 'failed', error: 'no capacity' } },
				},
			]),
		).rejects.toThrow(/is failed: no capacity/);
	});

	it.each([
		[
			'queue_timed_out',
			/is failed: Daytona found no free capacity for it in time \(queue_timed_out\)/,
		],
		[
			'boot_timed_out',
			/is failed: it was placed but did not finish booting in time \(boot_timed_out\)/,
		],
		[
			'image_build_timed_out',
			/is failed: the image build it waited for timed out \(image_build_timed_out\)/,
		],
	])('explains a create that ended with %s', async (error, message) => {
		const fake = createFakeContext({
			parameters: { ...createParams, additionalFields: { queueTimeoutSeconds: 30 } },
			routes: [
				{
					method: 'POST',
					path: `${API}/sandboxes`,
					reply: { status: 202, body: { ...fixture('createSandbox'), id: SBX } },
				},
				{
					method: 'GET',
					path: `${API}/sandboxes/${SBX}`,
					reply: { status: 200, body: { ...running, status: 'failed', error } },
				},
			],
		});
		await expect(sandboxCreate.execute.call(fake.ctx, 0)).rejects.toThrow(message);
		expect(fake.calls[0].body).toMatchObject({ create_timeout_seconds: 30 });
	});

	it('says a create still waits for capacity when the node stops waiting first', async () => {
		await expect(
			exec(sandboxCreate, { ...createParams, waitTimeoutSeconds: 1, additionalFields: {} }, [
				{
					method: 'POST',
					path: `${API}/sandboxes`,
					reply: (call) => {
						expect(call.body).not.toHaveProperty('create_timeout_seconds');
						return { status: 202, body: { ...fixture('createSandbox'), id: SBX } };
					},
				},
				{
					method: 'GET',
					path: `${API}/sandboxes/${SBX}`,
					reply: { status: 200, body: { ...running, status: 'queued' } },
				},
			]),
		).rejects.toThrow(/Last status: "queued"\. It still waits for capacity/);
	});

	it('registers a registry image first and boots from its id', async () => {
		const { calls } = await exec(
			sandboxCreate,
			{
				...createParams,
				persistent: false,
				registryImage: 'python:3.12-slim',
				additionalFields: {},
			},
			[
				{
					method: 'POST',
					path: `${API}/images`,
					reply: { status: 202, body: fixture('registryImageAccepted') },
				},
				{
					method: 'GET',
					path: /\/images\/img_/,
					reply: { status: 200, body: fixture('registryImageReady') },
				},
				{
					method: 'POST',
					path: `${API}/sandboxes`,
					reply: { status: 202, body: { ...fixture('createSandboxFromImage'), id: SBX } },
				},
				{ method: 'GET', path: `${API}/sandboxes/${SBX}`, reply: { status: 200, body: running } },
			],
		);
		expect(calls[0].body).toEqual({ source: { type: 'registry', ref: 'python:3.12-slim' } });
		expect(calls[1].qs).toEqual({ wait: 'ready', timeout_ms: 60_000 });
		expect((calls[2].body as IDataObject).image).toBe(fixture('registryImageAccepted').id);
		expect((calls[2].body as IDataObject).lifecycle_policy).toEqual({
			timeout_seconds: 1800,
			on_timeout: 'delete',
		});
	});

	it('rejects a lifetime above 86400 s before any request', async () => {
		await expect(
			exec(sandboxCreate, { ...createParams, lifetimeSeconds: 90_000 }, []),
		).rejects.toThrow(/Lifetime \(Seconds\) must be a whole number of seconds from 1 to 86400/);
	});
});

describe('Sandbox lifecycle', () => {
	it.each([
		['stop', sandboxStop, 'stopAccepted', 'stopped'],
		['start', sandboxStart, 'startAccepted', 'running'],
		['pause', sandboxPause, 'pauseAccepted', 'paused'],
		['resume', sandboxResume, 'resumeAccepted', 'running'],
	] as const)(
		'%s posts the transition and long-polls for %s',
		async (verb, op, accepted, target) => {
			const { json, calls } = await exec(
				op,
				{ sandboxId: SBX, waitUntilDone: true, waitTimeoutSeconds: 120 },
				[
					{
						method: 'POST',
						path: `${API}/sandboxes/${SBX}/${verb}`,
						reply: { status: 202, body: fixture(accepted) },
					},
					{
						method: 'GET',
						path: `${API}/sandboxes/${SBX}`,
						reply: { status: 200, body: { ...running, status: target } },
					},
				],
			);
			expect(calls[1].qs).toEqual(
				verb === 'start' || verb === 'resume'
					? { wait: 'running', timeout_ms: 5_000 }
					: { wait_exact: target, timeout_ms: 60_000 },
			);
			expect(json.status).toBe(target);
		},
	);

	it('returns the accepted status without waiting', async () => {
		const { json, calls } = await exec(sandboxPause, { sandboxId: SBX, waitUntilDone: false }, [
			{
				method: 'POST',
				path: `${API}/sandboxes/${SBX}/pause`,
				reply: { status: 202, body: fixture('pauseAccepted') },
			},
		]);
		expect(calls).toHaveLength(1);
		expect(json.status).toBe('pausing');
	});

	it.each([
		['n8n\u2019s n8n-workflow copy', true],
		['the package\u2019s n8n-workflow copy', false],
	])(
		'explains the 409 for stopping a non-persistent sandbox (recorded response, error from %s)',
		async (_, foreignErrors) => {
			await expect(
				exec(
					sandboxStop,
					{ sandboxId: SBX },
					[
						{
							method: 'POST',
							path: `${API}/sandboxes/${SBX}/stop`,
							reply: { status: 409, body: fixture('stopNotPersistent') },
						},
					],
					{ foreignErrors },
				),
			).rejects.toThrow(/is not persistent, so it cannot stop\. Delete it instead/);
		},
	);

	describe('waiting for capacity', () => {
		const accepted = {
			id: SBX,
			status: 'assigned',
			version: 11,
			start_pending: true,
			start_timeout_at: '2027-01-07T08:00:00Z',
		};
		const params = {
			sandboxId: SBX,
			waitUntilDone: true,
			waitTimeoutSeconds: 120,
			queueTimeoutSeconds: 0,
		};
		const sandbox = (fields: IDataObject) => ({ ...running, start_pending: false, ...fields });

		/** `verb` answers `post`; every read answers the next of `reads` (the last one repeats). */
		function routes(verb: string, post: FakeRoute['reply'], reads: IDataObject[]): FakeRoute[] {
			let n = 0;
			return [
				{ method: 'POST', path: `${API}/sandboxes/${SBX}/${verb}`, reply: post },
				{
					method: 'GET',
					path: `${API}/sandboxes/${SBX}`,
					reply: () => ({ status: 200, body: reads[Math.min(n++, reads.length - 1)] }),
				},
			];
		}
		const ok = { status: 202, body: accepted };
		const conflict = {
			status: 409,
			body: { code: 'CONFLICT', message: 'sandbox start already in progress or state changed' },
		};

		it('follows a queued start: ignores older reads and waits while it is pending', async () => {
			const { json, calls } = await exec(
				sandboxStart,
				params,
				routes('start', ok, [
					// From before the request: the last attempt's outcome.
					sandbox({ status: 'stopped', version: 10, last_error: 'QUEUE_TIMEOUT' }),
					sandbox({ status: 'stopped', version: 12, start_pending: true }),
					sandbox({ status: 'running', version: 14 }),
				]),
			);
			expect(json.status).toBe('running');
			expect(calls[0].body).toBeUndefined();
			expect(calls[1].qs).toEqual({ wait: 'running', timeout_ms: 5_000 });
			expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
		});

		it('ignores a running read from before the request', async () => {
			const { json } = await exec(
				sandboxStart,
				params,
				routes('start', ok, [
					sandbox({ status: 'running', version: 9 }),
					sandbox({ status: 'running', version: 13 }),
				]),
			);
			expect(json.version).toBe(13);
		});

		it.each([
			['start', sandboxStart, 'stopped'],
			['resume', sandboxResume, 'paused'],
		] as const)('reports a %s that found no capacity in time', async (verb, op, status) => {
			await expect(
				exec(
					op,
					{ ...params, queueTimeoutSeconds: 30 },
					routes(
						verb,
						(call) => {
							expect(call.body).toEqual({ queue_timeout_seconds: 30 });
							return ok;
						},
						[sandbox({ status, version: 12, last_error: 'QUEUE_TIMEOUT' })],
					),
				),
			).rejects.toThrow(
				new RegExp(`did not ${verb}: Daytona found no free capacity in time \\(QUEUE_TIMEOUT\\)`),
			);
		});

		it('reports a start that ended at rest for another reason', async () => {
			await expect(
				exec(
					sandboxStart,
					params,
					routes('start', ok, [sandbox({ status: 'stopped', version: 12, error: 'cancelled' })]),
				),
			).rejects.toThrow(/did not start: it is stopped again \(cancelled\)/);
		});

		it('without a version, only trusts the outcome of a start it saw pending', async () => {
			const unversioned = { status: 202, body: { id: SBX, status: 'assigned' } };
			const atRest = { status: 'stopped', last_error: 'QUEUE_TIMEOUT' };
			// The first read may be from before the request.
			const { json } = await exec(
				sandboxStart,
				params,
				routes('start', unversioned, [sandbox(atRest), sandbox({ status: 'running' })]),
			);
			expect(json.status).toBe('running');

			await expect(
				exec(
					sandboxStart,
					params,
					routes('start', unversioned, [
						sandbox({ status: 'assigned', start_pending: true }),
						sandbox(atRest),
					]),
				),
			).rejects.toThrow(/QUEUE_TIMEOUT/);
		});

		it('keeps waiting through a read that leaves start_pending out', async () => {
			const { json } = await exec(
				sandboxStart,
				params,
				routes('start', ok, [
					{ ...running, status: 'stopped', start_pending: undefined, version: 12 },
					sandbox({ status: 'running', version: 14 }),
				]),
			);
			expect(json.status).toBe('running');
		});

		it('takes a null start_pending after the request as no longer pending', async () => {
			await expect(
				exec(
					sandboxStart,
					params,
					routes('start', ok, [
						sandbox({
							status: 'stopped',
							version: 12,
							start_pending: null,
							last_error: 'QUEUE_TIMEOUT',
						}),
					]),
				),
			).rejects.toThrow(/QUEUE_TIMEOUT/);
		});

		it('says the start goes on when the node stops waiting first', async () => {
			await expect(
				exec(
					sandboxStart,
					{ ...params, waitTimeoutSeconds: 1 },
					routes('start', ok, [sandbox({ status: 'assigned', version: 11, start_pending: true })]),
				),
			).rejects.toThrow(/Timed out after 1 s .* The request still stands/);
		});

		it('joins a start that is already pending instead of failing on the 409', async () => {
			const pending = sandbox({ status: 'assigned', version: 11, start_pending: true });
			const waited = await exec(
				sandboxStart,
				params,
				routes('start', conflict, [pending, sandbox({ status: 'running', version: 12 })]),
			);
			expect(waited.json.status).toBe('running');

			// The first read after the 409 lags behind the start.
			const lagging = await exec(
				sandboxStart,
				params,
				routes('start', conflict, [
					sandbox({ status: 'stopped', version: 10 }),
					pending,
					sandbox({ status: 'running', version: 12 }),
				]),
			);
			expect(lagging.json.status).toBe('running');

			const unwaited = await exec(
				sandboxStart,
				{ ...params, waitUntilDone: false },
				routes('start', conflict, [pending]),
			);
			expect(unwaited.json).toMatchObject({ id: SBX, status: 'assigned', start_pending: true });
		});

		it('keeps any other 409', async () => {
			await expect(
				exec(
					sandboxStart,
					params,
					routes('start', conflict, [sandbox({ status: 'running', version: 12 })]),
				),
			).rejects.toThrow(/Cannot start sandbox "sbx_test": sandbox start already in progress/);
		});

		it('does not retry 429 LIMIT_EXCEEDED', async () => {
			const fake = createFakeContext({
				parameters: params,
				routes: routes(
					'start',
					{ status: 429, body: { code: 'LIMIT_EXCEEDED', message: 'sandbox limit reached' } },
					[],
				),
			});
			await expect(sandboxStart.execute.call(fake.ctx, 0)).rejects.toThrow(/LIMIT_EXCEEDED/);
			expect(fake.calls).toHaveLength(1);
		});

		it('rejects a queue timeout above a day before any request', async () => {
			await expect(
				exec(sandboxStart, { ...params, queueTimeoutSeconds: 90_000 }, []),
			).rejects.toThrow(
				/Queue Timeout \(Seconds\) must be a whole number of seconds from 0 to 86400/,
			);
		});
	});

	it('Delete waits until deleted; a 404 while waiting counts as deleted', async () => {
		const { json } = await exec(sandboxDelete, { sandboxId: SBX }, [
			{
				method: 'DELETE',
				path: `${API}/sandboxes/${SBX}`,
				reply: { status: 202, body: fixture('deleteAccepted') },
			},
			{
				method: 'GET',
				path: `${API}/sandboxes/${SBX}`,
				reply: { status: 404, body: { code: 'NOT_FOUND', message: 'not found' } },
			},
		]);
		expect(json).toEqual({ success: true, sandbox_id: SBX, status: 'deleted' });
	});
});

describe('Sandbox.GetMany', () => {
	it('searches with label and status filters and follows the cursor', async () => {
		const page = fixture('searchSandboxes');
		let n = 0;
		const { result, calls } = await exec(
			sandboxGetMany,
			{
				returnAll: true,
				filters: {
					labels: { entry: [{ name: 'purpose', value: 'x' }] },
					status: ['running', 'paused'],
				},
			},
			[
				{
					method: 'GET',
					path: `${API}/sandboxes/search`,
					reply: () => ({ status: 200, body: { ...page, next_cursor: ++n === 1 ? 'c2' : null } }),
				},
			],
		);
		expect(calls[0].qs).toEqual({
			labels: '{"purpose":"x"}',
			status: 'running,paused',
			limit: 200,
		});
		expect(calls[1].qs.cursor).toBe('c2');
		expect(result).toHaveLength(2 * (page.sandboxes as unknown[]).length);
	});
});

describe('Code.RunCommand', () => {
	const params = {
		command: 'echo out; exit 3',
		useEphemeralSandbox: false,
		sandboxId: SBX,
		additionalFields: {
			cwd: '/tmp',
			env: { entry: [{ name: 'BAR', value: 'per-call' }] },
			timeout: 60,
		},
	};

	it('posts kind=exec with waitMs/logs and maps the recorded result', async () => {
		const { json, calls } = await exec(codeRunCommand, params, [
			runningSandboxRoute(SBX),
			{
				method: 'POST',
				path: `${TOOLBOX}/${SBX}/processes`,
				reply: { status: 201, body: fixture('execExited') },
			},
		]);
		const post = calls[1];
		expect(post.qs).toEqual({ waitMs: 55_000, logs: 'text' });
		expect(post.body).toEqual({
			kind: 'exec',
			shellCommand: 'echo out; exit 3',
			timeoutMs: 60_000,
			cwd: '/tmp',
			env: { BAR: 'per-call' },
		});
		expect(json).toMatchObject({
			exit_code: 3,
			stdout: 'out\nfrom-create per-call\n/tmp\n/root\n',
			stderr: 'err\n',
			reason: 'exited',
			sandbox_id: SBX,
			ephemeral: false,
		});
	});

	it('long-polls /wait, then reads the rest of the log from the cursor', async () => {
		const runningRecord = {
			id: 'p_1',
			state: 'running',
			logs: {
				frames: [{ channel: 'stdout', data: 'a\n', cursor: 'c1' }],
				nextCursor: 'c1',
				eof: false,
			},
		};
		const { json, calls } = await exec(
			codeRunCommand,
			{ ...params, additionalFields: { timeout: 600 } },
			[
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/processes`,
					reply: { status: 201, body: runningRecord },
				},
				{
					method: 'GET',
					path: `${TOOLBOX}/${SBX}/processes/p_1/wait`,
					reply: { status: 200, body: { exitCode: 0, reason: 'exited' } },
				},
				{
					method: 'GET',
					path: `${TOOLBOX}/${SBX}/processes/p_1/logs`,
					reply: {
						status: 200,
						body: {
							frames: [{ channel: 'stderr', data: 'b\n', cursor: 'c2' }],
							nextCursor: 'c2',
							eof: true,
						},
					},
				},
			],
		);
		expect(calls[2].qs).toEqual({ timeoutMs: 55_000 });
		expect(calls[3].qs).toEqual({ encoding: 'text', cursor: 'c1' });
		expect(json).toMatchObject({ exit_code: 0, result: 'a\nb\n', stdout: 'a\n', stderr: 'b\n' });
	});

	it('turns the sandbox-side timeout (recorded timed_out record) into an error', async () => {
		await expect(
			exec(codeRunCommand, { ...params, additionalFields: { timeout: 2 } }, [
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/processes`,
					reply: { status: 201, body: fixture('execTimedOut') },
				},
			]),
		).rejects.toThrow(/did not finish within 2 s and was killed/);
	});

	it('explains the 409 of a stopped sandbox (recorded response)', async () => {
		await expect(
			exec(codeRunCommand, params, [
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/processes`,
					reply: { status: 409, body: fixture('toolboxNotRunning') },
				},
			]),
		).rejects.toThrow(/is not running\. Start or resume it first/);
	});

	it('ephemeral: creates a non-persistent sandbox with an explicit lifetime, deletes it and waits until deleted', async () => {
		let deleted = false;
		const { json, calls } = await exec(
			codeRunCommand,
			{
				command: 'id -un',
				useEphemeralSandbox: true,
				image: '',
				additionalFields: { timeout: 60, waitTimeoutSeconds: 120 },
			},
			[
				{
					method: 'POST',
					path: `${API}/sandboxes`,
					reply: {
						status: 202,
						body: { ...fixture('createSandbox'), id: SBX, toolbox_proxy_url: TOOLBOX },
					},
				},
				{
					method: 'GET',
					path: `${API}/sandboxes/${SBX}`,
					reply: () => ({
						status: 200,
						body: deleted ? { ...running, status: 'deleted' } : running,
					}),
				},
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/processes`,
					reply: { status: 201, body: fixture('execExited') },
				},
				{
					method: 'DELETE',
					path: `${API}/sandboxes/${SBX}`,
					reply: () => {
						deleted = true;
						return { status: 202, body: fixture('deleteAccepted') };
					},
				},
			],
		);
		expect((calls[0].body as IDataObject).persistent).toBe(false);
		expect((calls[0].body as IDataObject).lifecycle_policy).toEqual({
			timeout_seconds: 480,
			on_timeout: 'delete',
		});
		const [del, wait] = calls.slice(-2);
		expect(del.method).toBe('DELETE');
		expect(wait.qs).toMatchObject({ wait_exact: 'deleted' });
		expect(json).toMatchObject({ sandbox_id: SBX, ephemeral: true });
		expect(json).not.toHaveProperty('cleanup_warning');
	});
});

describe('Code.RunCode', () => {
	const params = {
		code: '40 + 2',
		language: 'python',
		useEphemeralSandbox: false,
		sandboxId: SBX,
		additionalFields: {},
	};

	it('posts kind=code with the language and maps outputs', async () => {
		const { json, calls } = await exec(codeRunCode, params, [
			runningSandboxRoute(SBX),
			{
				method: 'POST',
				path: `${TOOLBOX}/${SBX}/processes`,
				reply: { status: 201, body: fixture('codePython') },
			},
		]);
		expect(calls[1].body).toEqual({ kind: 'code', code: '40 + 2', language: 'python' });
		expect(json).toMatchObject({
			exit_code: 0,
			stdout: 'hello 3\n',
			outputs: [{ type: 'execute_result', data: { 'text/plain': '42' } }],
			error: null,
		});
	});

	it('runs with env in its own session and deletes it', async () => {
		const { json, calls } = await exec(
			codeRunCode,
			{ ...params, additionalFields: { env: { entry: [{ name: 'X', value: 'isolated' }] } } },
			[
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/sessions`,
					reply: { status: 201, body: fixture('createSession') },
				},
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/processes`,
					reply: { status: 201, body: fixture('codeInSession') },
				},
				{ method: 'DELETE', path: /\/sessions\/s_/, reply: { status: 204, body: '' } },
			],
		);
		const sessionId = fixture('createSession').id;
		expect(calls[1].body).toEqual({ kernel: 'python', env: { X: 'isolated' } });
		expect(calls[2].body).toEqual({ kind: 'code', code: '40 + 2', sessionId });
		expect(calls[3].path).toBe(`/toolbox/${SBX}/sessions/${sessionId}`);
		expect(json.stdout).toBe('isolated\n');
	});

	it('reports a kernel that could not run the code', async () => {
		await expect(
			exec(codeRunCode, params, [
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/processes`,
					reply: {
						status: 201,
						body: {
							id: 'p_x',
							state: 'terminal',
							reason: 'failed',
							logs: {
								frames: [
									{
										channel: 'setup',
										data: 'code run failed: no python in the image; install python3 to use the python interpreter\n',
									},
								],
								nextCursor: 'c',
								eof: true,
							},
						},
					},
				},
			]),
		).rejects.toThrow(/did not run the code: code run failed: no python in the image/);
	});
});

describe('File and Git', () => {
	it('rejects relative paths without a request', async () => {
		const fake = createFakeContext({ parameters: { sandboxId: SBX, path: 'repo' }, routes: [] });
		await expect(fileList.execute.call(fake.ctx, 0)).rejects.toThrow(
			/Path must be an absolute path/,
		);
		expect(fake.calls).toHaveLength(0);
	});

	it('lists with a path query (recorded entries)', async () => {
		const { json, calls } = await exec(fileList, { sandboxId: SBX, path: '/root/n8n-v2/dir' }, [
			runningSandboxRoute(SBX),
			{
				method: 'GET',
				path: `${TOOLBOX}/${SBX}/files`,
				reply: { status: 200, body: fixture('fileList') },
			},
		]);
		expect(calls[1].qs).toEqual({ path: '/root/n8n-v2/dir' });
		expect(json).toMatchObject({ sandbox_id: SBX, path: '/root/n8n-v2/dir', count: 1 });
	});

	it('uploads multipart to /files/upload and downloads bytes', async () => {
		const up = await exec(
			fileUpload,
			{ sandboxId: SBX, remotePath: '/root/a.txt', binaryPropertyName: 'data' },
			[
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/files/upload`,
					reply: { status: 200, body: '' },
				},
			],
			{ inputBinary: makeBinaryInput(Buffer.from('héllo'), 'a.txt', 'text/plain') },
		);
		expect(up.calls[1].qs).toEqual({ path: '/root/a.txt' });
		expect(up.calls[1].body).toBeInstanceOf(FormData);
		expect(up.json).toMatchObject({ success: true, remote_path: '/root/a.txt', size_bytes: 6 });

		const down = await exec(
			fileDownload,
			{ sandboxId: SBX, remotePath: '/root/a.txt', binaryPropertyName: 'data' },
			[
				runningSandboxRoute(SBX),
				{
					method: 'GET',
					path: `${TOOLBOX}/${SBX}/files/download`,
					reply: {
						status: 200,
						body: Buffer.from('héllo'),
						headers: { 'content-type': 'application/octet-stream' },
					},
				},
			],
		);
		expect(Buffer.from(String(down.result[0].binary!.data.data), 'base64').toString()).toBe(
			'héllo',
		);
		expect(down.json).toMatchObject({ file_name: 'a.txt', mime_type: 'application/octet-stream' });
	});

	it('returns the commit hash (recorded response)', async () => {
		const { json } = await exec(
			gitCommit,
			{
				sandboxId: SBX,
				path: '/root/repo',
				message: 'm',
				author: 'a',
				email: 'e@x.io',
				additionalFields: {},
			},
			[
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/git/commit`,
					reply: { status: 200, body: fixture('gitCommit') },
				},
			],
		);
		expect(json.hash).toBe(fixture('gitCommit').hash);
	});
});

describe('Sandbox.GetPreviewUrl', () => {
	it('signed: POST signed-preview-urls with expires_in_seconds', async () => {
		const { json, calls } = await exec(
			sandboxGetPreviewUrl,
			{ sandboxId: SBX, port: 8080, urlType: 'signed', expiresInSeconds: 120 },
			[
				{
					method: 'POST',
					path: `${API}/sandboxes/${SBX}/ports/8080/signed-preview-urls`,
					reply: { status: 201, body: fixture('signedPreviewUrl') },
				},
			],
		);
		expect(calls[0].body).toEqual({ expires_in_seconds: 120 });
		expect(json).toMatchObject({
			...fixture('signedPreviewUrl'),
			sandbox_id: SBX,
			port: 8080,
			url_type: 'signed',
		});
	});

	it('standard: POST preview-url returns the URL and its token', async () => {
		const { json, calls } = await exec(
			sandboxGetPreviewUrl,
			{ sandboxId: SBX, port: 8080, urlType: 'standard' },
			[
				{
					method: 'POST',
					path: `${API}/sandboxes/${SBX}/ports/8080/preview-url`,
					reply: { status: 201, body: fixture('previewUrl') },
				},
			],
		);
		expect(calls[0].body).toBeUndefined();
		expect(json).toMatchObject({
			url: expect.stringMatching(/^https:\/\/8080-/),
			token: expect.any(String),
		});
	});

	it.each([
		['signed', 'signed-preview-urls', 'signedPreviewUrl'],
		['standard', 'preview-url', 'previewUrl'],
	])('%s: accepts a numeric string Port from an expression', async (urlType, route, reply) => {
		const { json, calls } = await exec(
			sandboxGetPreviewUrl,
			{ sandboxId: SBX, port: '8080', urlType },
			[
				{
					method: 'POST',
					path: `${API}/sandboxes/${SBX}/ports/8080/${route}`,
					reply: { status: 201, body: fixture(reply) },
				},
			],
		);
		expect(calls).toHaveLength(1);
		expect(json.port).toBe(8080);
	});

	describe.each(['signed', 'standard'])('%s: invalid Port', (urlType) => {
		it.each(['not-a-port', '8080abc', '', '80.5', '0', '65536', 0, 65536, 80.5, null, [8080]])(
			'rejects %j before any request',
			async (port) => {
				const { ctx, calls } = createFakeContext({
					parameters: { sandboxId: SBX, port, urlType },
					routes: [],
				});
				await expect(sandboxGetPreviewUrl.execute.call(ctx, 0)).rejects.toThrow(
					/Port must be a whole number from 1 to 65535/,
				);
				expect(calls).toHaveLength(0);
			},
		);
	});
});

describe('Image and Volume', () => {
	it('Image.Create from a Dockerfile waits until ready (recorded responses)', async () => {
		const { json, calls } = await exec(
			imageCreate,
			{
				source: 'dockerfile',
				dockerfile: 'FROM debian:trixie-slim\n',
				name: 'img',
				waitUntilReady: true,
				waitTimeoutSeconds: 60,
				additionalFields: { cpuArch: 'amd64' },
			},
			[
				{
					method: 'POST',
					path: `${API}/images`,
					reply: { status: 202, body: fixture('dockerfileImageAccepted') },
				},
				{
					method: 'GET',
					path: /\/images\/img_/,
					reply: { status: 200, body: fixture('dockerfileImageReady') },
				},
			],
		);
		expect(calls[0].body).toEqual({
			dockerfile: 'FROM debian:trixie-slim\n',
			name: 'img',
			cpu_arch: 'amd64',
		});
		expect(json.status).toBe('ready');
	});

	it('Image.Create turns a registry image plus entrypoint into a Dockerfile', async () => {
		const { calls } = await exec(
			imageCreate,
			{
				source: 'registry',
				registryImage: 'alpine:3.20',
				name: '',
				waitUntilReady: true,
				additionalFields: { entrypoint: 'sleep,infinity' },
			},
			[
				{
					method: 'POST',
					path: `${API}/images`,
					reply: { status: 202, body: fixture('dockerfileImageAccepted') },
				},
				{
					method: 'GET',
					path: /\/images\/img_/,
					reply: { status: 200, body: fixture('dockerfileImageReady') },
				},
			],
		);
		expect(calls[0].body).toEqual({
			dockerfile: 'FROM alpine:3.20\nENTRYPOINT ["sleep","infinity"]\n',
		});
	});

	it('waiting for an image retries a transient 502 and reports a failed build', async () => {
		let reads = 0;
		await expect(
			exec(
				imageCreate,
				{
					source: 'registry',
					registryImage: 'nope:latest',
					name: '',
					waitUntilReady: true,
					additionalFields: {},
				},
				[
					{
						method: 'POST',
						path: `${API}/images`,
						reply: { status: 202, body: { id: 'img_bad', status: 'pending' } },
					},
					{
						method: 'GET',
						path: `${API}/images/img_bad`,
						reply: () =>
							++reads === 1
								? { status: 502, body: { code: 'BAD_GATEWAY', message: 'bad gateway' } }
								: {
										status: 200,
										body: { id: 'img_bad', status: 'failed', error: 'manifest unknown' },
									},
					},
				],
			),
		).rejects.toThrow(/failed to build: manifest unknown/);
		expect(reads).toBe(2);
	});

	it('Volume.Delete explains a volume that is still attached', async () => {
		await expect(
			exec(volumeDelete, { volumeId: 'vol_1' }, [
				{
					method: 'DELETE',
					path: `${API}/volumes/vol_1`,
					reply: {
						status: 409,
						body: {
							code: 'CONFLICT',
							message: 'volume is attached to a sandbox',
							source: 'DAYTONA_API',
						},
					},
				},
			]),
		).rejects.toThrow(/still attached to a sandbox/);
	});
});

describe('node router', () => {
	it('routes resource.operation and honours Continue On Fail', async () => {
		const node = new DaytonaV2();
		const fake = createFakeContext({
			parameters: { resource: 'sandbox', operation: 'stop', sandboxId: SBX },
			routes: [
				{
					method: 'POST',
					path: `${API}/sandboxes/${SBX}/stop`,
					reply: { status: 409, body: recorded.stopNotPersistent.response },
				},
			],
		});
		(fake.ctx as unknown as { continueOnFail: () => boolean }).continueOnFail = () => true;
		const [items] = await node.execute.call(fake.ctx);
		expect(items[0].json.error).toMatch(/not persistent/);
		expect(items[0].pairedItem).toEqual({ item: 0 });
	});

	it('uses the v2 base URL for a credential that still stores the v0 default', async () => {
		const { calls } = await exec(
			sandboxGetMany,
			{ returnAll: false, limit: 1, filters: {} },
			[
				{
					method: 'GET',
					path: `${API}/sandboxes/search`,
					reply: { status: 200, body: { sandboxes: [], next_cursor: null } },
				},
			],
			{
				credentials: {
					apiKey: 'dtn_test',
					baseUrl: 'https://app.daytona.io/api',
					organizationId: 'org',
				},
			},
		);
		expect(calls[0].url.startsWith(`${API}/sandboxes/search`)).toBe(true);
		expect(calls[0].headers).not.toHaveProperty('X-Daytona-Organization-ID');
	});
});

describe('image picker', () => {
	it('searches ready project and platform images and submits the ID', async () => {
		const fake = createFakeContext({
			parameters: {},
			routes: [
				{
					method: 'GET',
					path: `${API}/images/search`,
					reply: {
						status: 200,
						body: {
							images: [
								{ id: 'img_base', name: 'daytona-base', status: 'ready', platform: true },
								{ id: 'img_anon', name: null, status: 'ready', anonymous: true },
							],
							next_cursor: null,
						},
					},
				},
			],
		});
		const options = await getImages.call(fake.ctx as never);
		expect(fake.calls[0].qs).toEqual({
			platform: 'any',
			status: 'ready',
			sort: 'name',
			order: 'asc',
			limit: 200,
		});
		expect(options).toEqual([
			{
				name: '(Platform Default)',
				value: '',
				description: 'Boot the platform default image (daytona-base)',
			},
			{ name: 'daytona-base (platform)', value: 'img_base' },
			{ name: 'img_anon (anonymous)', value: 'img_anon' },
		]);
	});
});

describe('review follow-ups', () => {
	const createParams = {
		image: '',
		registryImage: '',
		name: '',
		persistent: false,
		lifetimeSeconds: 600,
		waitUntilRunning: true,
		waitTimeoutSeconds: 120,
		additionalFields: {},
	};

	it('retries a throttled create (429 with retry_after_seconds)', async () => {
		const { calls } = await exec(sandboxCreate, createParams, [
			{
				method: 'POST',
				path: `${API}/sandboxes`,
				times: 1,
				reply: {
					status: 429,
					body: { code: 'RATE_LIMITED', message: 'slow down', retry_after_seconds: 1 },
				},
			},
			{
				method: 'POST',
				path: `${API}/sandboxes`,
				reply: { status: 202, body: { ...fixture('createSandbox'), id: SBX } },
			},
			{ method: 'GET', path: `${API}/sandboxes/${SBX}`, reply: { status: 200, body: running } },
		]);
		expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
	});

	it('does not retry 429 LIMIT_EXCEEDED (a quota does not clear by waiting)', async () => {
		const fake = createFakeContext({
			parameters: createParams,
			routes: [
				{
					method: 'POST',
					path: `${API}/sandboxes`,
					reply: {
						status: 429,
						body: {
							code: 'LIMIT_EXCEEDED',
							message: 'sandbox limit reached',
							limit: 'max_sandboxes',
							current: 10,
							max: 10,
						},
					},
				},
			],
		});
		await expect(sandboxCreate.execute.call(fake.ctx, 0)).rejects.toThrow(
			/LIMIT_EXCEEDED: sandbox limit reached/,
		);
		expect(fake.calls).toHaveLength(1);
	});

	it('an image wait whose reads keep timing out ends as a named timeout at its deadline', async () => {
		const started = Date.now();
		await expect(
			exec(
				imageCreate,
				{
					source: 'registry',
					registryImage: 'alpine:3.20',
					name: '',
					waitUntilReady: true,
					waitTimeoutSeconds: 1,
					additionalFields: {},
				},
				[
					{
						method: 'POST',
						path: `${API}/images`,
						reply: { status: 202, body: { id: 'img_slow', status: 'pending' } },
					},
					{ method: 'GET', path: `${API}/images/img_slow`, reply: { networkError: 'ETIMEDOUT' } },
				],
			),
		).rejects.toThrow(/Timed out after 1 s waiting for image "img_slow" to be ready/);
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it.each([
		[
			sandboxGetMany,
			{ returnAll: false, limit: 2.5, filters: {} },
			/Limit must be a whole number from 1 to 200/,
		],
		[
			imageGetMany,
			{ returnAll: false, limit: 0, filters: {} },
			/Limit must be a whole number from 1 to 200/,
		],
		[
			sandboxStop,
			{ sandboxId: SBX, waitUntilDone: true, waitTimeoutSeconds: -1 },
			/Wait Timeout \(Seconds\) must be/,
		],
		[
			codeRunCommand,
			{
				command: 'x',
				useEphemeralSandbox: false,
				sandboxId: SBX,
				additionalFields: { timeout: 0 },
			},
			/Timeout \(Seconds\) must be/,
		],
		[
			gitCommit,
			{
				sandboxId: SBX,
				path: '/root/r',
				message: '  ',
				author: 'a',
				email: 'e',
				additionalFields: {},
			},
			/Message is required/,
		],
	] as const)(
		'validates expression-resolved parameters before any request (%#)',
		async (op, params, error) => {
			const fake = createFakeContext({ parameters: params as Record<string, unknown>, routes: [] });
			await expect((op as { execute: Execute }).execute.call(fake.ctx, 0)).rejects.toThrow(error);
			expect(fake.calls).toHaveLength(0);
		},
	);

	it('follows next_cursor past an empty page', async () => {
		let n = 0;
		const { result } = await exec(sandboxGetMany, { returnAll: true, filters: {} }, [
			{
				method: 'GET',
				path: `${API}/sandboxes/search`,
				reply: () =>
					++n === 1
						? { status: 200, body: { sandboxes: [], next_cursor: 'c2' } }
						: { status: 200, body: { sandboxes: [{ id: 'sbx_a' }], next_cursor: null } },
			},
		]);
		expect(result.map((r) => r.json.id)).toEqual(['sbx_a']);
	});

	it('Git Pull and Push send the repository path, credentials and refuse relative paths', async () => {
		for (const [op, route] of [
			[gitPull, 'pull'],
			[gitPush, 'push'],
		] as const) {
			const { json, calls } = await exec(
				op,
				{ sandboxId: SBX, path: '/root/repo', additionalFields: { username: 'u', password: 'p' } },
				[
					runningSandboxRoute(SBX),
					{
						method: 'POST',
						path: `${TOOLBOX}/${SBX}/git/${route}`,
						reply: { status: 200, body: '' },
					},
				],
			);
			expect(calls[1].body).toEqual({ path: '/root/repo', username: 'u', password: 'p' });
			expect(json).toEqual({ success: true, sandbox_id: SBX, path: '/root/repo' });
			const fake = createFakeContext({
				parameters: { sandboxId: SBX, path: 'repo', additionalFields: {} },
				routes: [],
			});
			await expect(op.execute.call(fake.ctx, 0)).rejects.toThrow(/Path must be an absolute path/);
		}
	});

	it('Run Code reports a session that could not be deleted as a warning', async () => {
		const { json } = await exec(
			codeRunCode,
			{
				code: 'x',
				language: 'python',
				useEphemeralSandbox: false,
				sandboxId: SBX,
				additionalFields: { env: { entry: [{ name: 'X', value: '1' }] } },
			},
			[
				runningSandboxRoute(SBX),
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/sessions`,
					reply: { status: 201, body: fixture('createSession') },
				},
				{
					method: 'POST',
					path: `${TOOLBOX}/${SBX}/processes`,
					reply: { status: 201, body: fixture('codeInSession') },
				},
				{
					method: 'DELETE',
					path: /\/sessions\//,
					reply: { status: 403, body: { code: 'FORBIDDEN', message: 'forbidden' } },
				},
			],
		);
		expect(json.stdout).toBe('isolated\n');
		expect(json.session_cleanup_warning).toMatch(/Failed to delete interpreter session s_/);
	});

	it('keeps a literal percent sequence in a plain filename=', async () => {
		const { json } = await exec(
			fileDownload,
			{ sandboxId: SBX, remotePath: '/root/a.txt', binaryPropertyName: 'data' },
			[
				runningSandboxRoute(SBX),
				{
					method: 'GET',
					path: `${TOOLBOX}/${SBX}/files/download`,
					reply: {
						status: 200,
						body: Buffer.from('x'),
						headers: { 'content-disposition': 'attachment; filename="100%41.txt"' },
					},
				},
			],
		);
		expect(json.file_name).toBe('100%41.txt');
	});
});

describe('a failed follow does not leave the process running', () => {
	const runningRecord = {
		id: 'p_1',
		state: 'running',
		logs: { frames: [], nextCursor: 'c0', eof: false },
	};

	it.each([
		['Run Command', codeRunCommand, { command: 'sleep 600' }, ['DELETE']],
		[
			'Run Code',
			codeRunCode,
			{ code: 'import time; time.sleep(600)', language: 'python' },
			['POST', 'DELETE'],
		],
	] as const)(
		'%s: a /wait failure interrupts/kills the process, then reports the error',
		async (_, op, params, cleanup) => {
			const fake = createFakeContext({
				parameters: {
					...params,
					useEphemeralSandbox: false,
					sandboxId: SBX,
					additionalFields: { timeout: 600 },
				},
				routes: [
					runningSandboxRoute(SBX),
					{
						method: 'POST',
						path: `${TOOLBOX}/${SBX}/processes`,
						reply: { status: 201, body: runningRecord },
					},
					{
						method: 'GET',
						path: `${TOOLBOX}/${SBX}/processes/p_1/wait`,
						reply: { status: 403, body: { code: 'FORBIDDEN', message: 'forbidden' } },
					},
					{
						method: 'POST',
						path: `${TOOLBOX}/${SBX}/processes/p_1/signals`,
						reply: { status: 204, body: '' },
					},
					{
						method: 'DELETE',
						path: `${TOOLBOX}/${SBX}/processes/p_1`,
						reply: { status: 204, body: '' },
					},
				],
			});
			await expect((op as { execute: Execute }).execute.call(fake.ctx, 0)).rejects.toThrow(
				/FORBIDDEN: forbidden/,
			);
			const after = fake.calls.slice(fake.calls.findIndex((c) => c.path.endsWith('/wait')) + 1);
			expect(after.map((c) => c.method)).toEqual(cleanup);
			if (cleanup.length === 2) expect(after[0].body).toEqual({ signal: 'SIGINT' });
		},
	);
});
