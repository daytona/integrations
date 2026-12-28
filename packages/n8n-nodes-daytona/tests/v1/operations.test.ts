import { describe, expect, it } from 'vitest';

import * as sandboxGetPreviewUrl from '../../nodes/Daytona/v1/actions/sandbox/getPreviewUrl.operation';
import { createFakeContext } from '../helpers/fake-api';

const V0_API = 'https://app.daytona.io/api';
const SBX = 'sbx_test';

describe('Sandbox.GetPreviewUrl', () => {
	it.each([
		['signed', 'signed-preview-url'],
		['standard', 'preview-url'],
	])('%s: accepts a numeric string Port from an expression', async (urlType, route) => {
		const { ctx, calls } = createFakeContext({
			typeVersion: 1,
			parameters: { sandboxId: SBX, port: '8080', urlType },
			routes: [
				{
					method: 'GET',
					path: `${V0_API}/sandbox/${SBX}/ports/8080/${route}`,
					reply: { status: 200, body: { url: 'https://preview.example.com' } },
				},
			],
		});
		const result = await sandboxGetPreviewUrl.execute.call(ctx, 0);
		expect(calls).toHaveLength(1);
		expect(result[0].json.port).toBe(8080);
	});

	describe.each(['signed', 'standard'])('%s: invalid Port', (urlType) => {
		it.each(['not-a-port', '8080abc', '', '80.5', '0', '65536', 0, 65536, 80.5, null, [8080]])(
			'rejects %j before any request',
			async (port) => {
				const { ctx, calls } = createFakeContext({
					typeVersion: 1,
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
