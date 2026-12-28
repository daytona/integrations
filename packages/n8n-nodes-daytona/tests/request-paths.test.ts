import type { INode, INodeProperties, INodeType } from 'n8n-workflow';
import { NodeHelpers } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { Daytona } from '../nodes/Daytona/Daytona.node';
import * as v1 from '../nodes/Daytona/v1/helpers/constants';
import * as v2 from '../nodes/Daytona/v2/helpers/constants';
import { createFakeContext } from './helpers/fake-api';

const INVALID = ['', ' ', '.', '..', ' .. '];
const ID_PARAMETERS = ['sandboxId', 'snapshotId', 'volumeId', 'imageId'];

type Builder = (...args: unknown[]) => string;

function builders(value: unknown, name: string): Array<[string, Builder]> {
	if (typeof value === 'function') return [[name, value as Builder]];
	if (!value || typeof value !== 'object') return [];
	return Object.entries(value).flatMap(([key, child]) => builders(child, `${name}.${key}`));
}

/** Every operation of a node version that has an ID field, read from its description. */
function operationsWithId(node: INodeType) {
	const shown = (property: INodeProperties, key: string) =>
		(property.displayOptions?.show?.[key] ?? []) as string[];
	return node.description.properties
		.filter((property) => ID_PARAMETERS.includes(property.name))
		.flatMap((property) =>
			shown(property, 'resource').flatMap((resource) =>
				shown(property, 'operation').map((operation) => ({
					resource,
					operation,
					idName: property.name,
					label: property.displayName,
				})),
			),
		);
}

describe.each([1, 2])('version %i request paths', (version) => {
	const node = new Daytona().getNodeType(version);
	const constants = version === 1 ? v1 : v2;

	it.each([
		...builders(constants.API_ENDPOINTS, 'API_ENDPOINTS'),
		...builders(constants.TOOLBOX_ENDPOINTS, 'TOOLBOX_ENDPOINTS'),
	])('%s keeps each value in its own segment', (_, build) => {
		const valid = Array.from({ length: build.length }, () => 'value');
		const segments = build(...valid).split('/').length;
		for (let index = 0; index < build.length; index++) {
			const args = (value: string) => valid.map((other, i) => (i === index ? value : other));
			for (const value of ['', '.', '..']) {
				expect(() => build(...args(value))).toThrow(/Invalid value in a request path/);
			}
			const path = build(...args('a/b?c#d'));
			expect(new URL(path, 'https://api.example.com').pathname).toBe(path);
			expect(path.split('/')).toHaveLength(segments);
		}
	});

	const operations = operationsWithId(node);

	it('finds the operations with an ID field', () => {
		expect(operations.length).toBeGreaterThan(20);
	});

	it.each(operations)(
		'$resource $operation rejects an invalid $idName before any request',
		async ({ resource, operation, idName, label }) => {
			const defaults = NodeHelpers.getNodeParameters(
				node.description.properties,
				{ resource, operation, useEphemeralSandbox: false },
				true,
				false,
				{ typeVersion: version } as INode,
				node.description,
			);
			for (const id of INVALID) {
				const { ctx, calls } = createFakeContext({
					typeVersion: version,
					parameters: { ...defaults, code: '1', command: 'true', [idName]: id },
					routes: [],
				});
				await expect(node.execute!.call(ctx)).rejects.toThrow(
					new RegExp(`^${label} is (required|not valid)`),
				);
				expect(calls).toHaveLength(0);
			}
		},
	);
});
