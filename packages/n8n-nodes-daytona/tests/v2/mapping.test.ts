/* eslint-disable @n8n/community-nodes/no-restricted-imports */
import { describe, expect, it } from 'vitest';

import { collectOutput, parseCodeFrames } from '../../nodes/Daytona/v2/helpers/process';
import { buildCreateSandboxBody, withoutSecrets } from '../../nodes/Daytona/v2/helpers/sandbox';
import { normalizeBaseUrl, scopedToolboxUrl } from '../../nodes/Daytona/v2/helpers/transport';
import { fixedCollectionToObject } from '../../nodes/Daytona/v2/helpers/utils';
import type {
	LogFrame,
	ProcessRecord,
	SandboxCreateOperation,
} from '../../nodes/Daytona/v2/helpers/types';
import { fixtureAs } from '../helpers/fake-api';

describe('base URL', () => {
	it.each([
		[undefined, 'https://api.daytona.com'],
		['', 'https://api.daytona.com'],
		['  https://app.daytona.io/api/ ', 'https://api.daytona.com'],
		['https://APP.daytona.io/api', 'https://api.daytona.com'],
		['https://api.daytona.com/', 'https://api.daytona.com'],
		['https://daytona.example.com/api', 'https://daytona.example.com/api'],
	])('%j -> %s', (raw, expected) => {
		expect(normalizeBaseUrl(raw)).toBe(expected);
	});

	it('scopes the toolbox proxy URL to the sandbox, expanding a placeholder', () => {
		expect(scopedToolboxUrl('https://proxy.ash-1.us-east.daytona.app/toolbox/', 'sbx_a')).toBe(
			'https://proxy.ash-1.us-east.daytona.app/toolbox/sbx_a',
		);
		expect(scopedToolboxUrl('https://tb.example/{sandboxId}/x', 'sbx_a')).toBe(
			'https://tb.example/sbx_a/x',
		);
	});
});

describe('create request body', () => {
	it('non-persistent: explicit lifetime, deleted on timeout and on idle', () => {
		const body = buildCreateSandboxBody({
			persistent: false,
			lifetimeSeconds: 600,
			idleTimeoutMinutes: 5,
			idempotencyKey: 'k1',
		});
		expect(body).toEqual({
			persistent: false,
			lifecycle_policy: {
				timeout_seconds: 600,
				on_timeout: 'delete',
				idle_expiry_seconds: 300,
				on_idle_timeout: 'delete',
			},
			idempotency_key: 'k1',
			wait_seconds: 0,
		});
	});

	it('persistent: stops at the end of the lifetime, which is capped at the plan maximum', () => {
		const body = buildCreateSandboxBody({ persistent: true, lifetimeSeconds: 90_000 });
		expect(body.lifecycle_policy).toEqual({ timeout_seconds: 86_400, on_timeout: 'stop' });
		expect(body.idempotency_key).toMatch(
			/^n8n-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	it('maps resources, network policy, volumes and the rest to v2 fields', () => {
		const body = buildCreateSandboxBody({
			image: 'img_x',
			name: 'n',
			persistent: true,
			lifetimeSeconds: 3600,
			cpu: 1.5,
			memoryGiB: 2,
			diskGiB: 10,
			env: { A: '1' },
			labels: { team: 'x' },
			region: 'us',
			user: 'root',
			networkBlockAll: true,
			networkAllowCidrs: ['10.0.0.0/8'],
			networkAllowDomains: ['pypi.org'],
			volumes: [{ volume: 'vol_1', mount_path: '/root/data', read_only: true }],
			idempotencyKey: 'k',
		});
		expect(body).toMatchObject({
			image: 'img_x',
			name: 'n',
			cpu: 1.5,
			memory_mib: 2048,
			disk_mib: 10240,
			env: { A: '1' },
			labels: { team: 'x' },
			region_id: 'us',
			user: 'root',
			network_policy: { block_all: true, allow_cidrs: ['10.0.0.0/8'], allow_domains: ['pypi.org'] },
			volumes: [{ volume: 'vol_1', mount_path: '/root/data', read_only: true }],
		});
	});

	it('an allow list of CIDRs turns on default deny (the API refuses it without)', () => {
		const body = buildCreateSandboxBody({
			persistent: false,
			lifetimeSeconds: 60,
			networkAllowCidrs: ['10.0.0.0/8'],
		});
		expect(body.network_policy).toEqual({ block_all: true, allow_cidrs: ['10.0.0.0/8'] });
	});

	it('keeps user keys such as __proto__ as own properties', () => {
		const env = fixedCollectionToObject({
			entry: [
				{ name: '__proto__', value: 'x' },
				{ name: 'A', value: '1' },
			],
		});
		expect(Object.keys(env!)).toEqual(['__proto__', 'A']);
		expect(JSON.stringify(env)).toBe('{"__proto__":"x","A":"1"}');
	});

	it('drops the one-time access token from the recorded create response', () => {
		const created = fixtureAs<SandboxCreateOperation>('createSandbox');
		expect(created.access_token).toBeDefined();
		const clean = withoutSecrets(created);
		expect(clean).not.toHaveProperty('access_token');
		expect(clean).not.toHaveProperty('access_token_expires_at');
		expect(clean.id).toBe(created.id);
	});
});

describe('process output mapping (recorded frames)', () => {
	it('splits exec stdout and stderr and keeps the interleaved result', () => {
		const exec = fixtureAs<ProcessRecord>('execExited');
		expect(collectOutput(exec.logs!.frames)).toEqual({
			stdout: 'out\nfrom-create per-call\n/tmp\n/root\n',
			stderr: 'err\n',
			result: 'out\nerr\nfrom-create per-call\n/tmp\n/root\n',
		});
	});

	it('reads a python execute_result and ignores setup frames in the result', () => {
		const code = fixtureAs<ProcessRecord>('codePython');
		const out = parseCodeFrames(code.logs!.frames);
		expect(out.stdout).toBe('hello 3\n');
		expect(out.result).toBe('hello 3\n');
		expect(out.outputs).toEqual([{ type: 'execute_result', data: { 'text/plain': '42' } }]);
		expect(out.error).toBeNull();
		expect(out.setup).toContain('python kernel ready');
	});

	it('reads a python error frame', () => {
		const code = fixtureAs<ProcessRecord>('codeError');
		const out = parseCodeFrames(code.logs!.frames);
		expect(out.error).toMatchObject({ name: 'ValueError', value: 'boom' });
		expect(out.error!.traceback.at(-1)).toBe('ValueError: boom');
	});

	it('joins a rich payload split across frames (e.g. a chart) and unwraps {data, mime}', () => {
		const payload = JSON.stringify({
			'image/png': 'iVBORw0KGgo'.repeat(10),
			'text/plain': '<Figure>',
		});
		const frames: LogFrame[] = [
			{ channel: 'display', data: payload.slice(0, 20) },
			{ channel: 'stdout', data: 'between\n' },
			{ channel: 'display', data: payload.slice(20) },
			{ channel: 'execute_result', data: JSON.stringify({ data: 42, mime: 'application/json' }) },
		];
		const out = parseCodeFrames(frames);
		expect(out.stdout).toBe('between\n');
		expect(out.outputs).toEqual([
			{ type: 'display', data: JSON.parse(payload) },
			{ type: 'execute_result', data: { 'application/json': 42 } },
		]);
	});
});
