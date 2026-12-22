/* eslint-disable @n8n/community-nodes/no-restricted-imports */
import type { INode, INodeTypeDescription } from 'n8n-workflow';
import { NodeHelpers } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { DaytonaApi } from '../../credentials/DaytonaApi.credentials';
import { Daytona } from '../../nodes/Daytona/Daytona.node';
import cloneBuildDownload from '../../docs/examples/clone-build-download.json';
import runPythonEphemeral from '../../docs/examples/run-python-ephemeral.json';
import webAppWithPreview from '../../docs/examples/web-app-with-preview.json';
import v1CloneBuildDownload from '../v1/fixtures/clone-build-download.json';
import v1RunPythonEphemeral from '../v1/fixtures/run-python-ephemeral.json';
import v1WebAppWithPreview from '../v1/fixtures/web-app-with-preview.json';

const NODE_TYPE = '@daytona/n8n-nodes-daytona.daytona';

interface WorkflowJson {
	nodes: Array<Omit<INode, 'parameters'> & { parameters: Record<string, unknown> }>;
}

function daytonaNodes(workflow: unknown) {
	return (workflow as WorkflowJson).nodes.filter((node) => node.type === NODE_TYPE);
}

/**
 * A saved node is valid for a version when it has no parameter issues (missing
 * required fields) and every parameter it stores is one the version shows for
 * its resource and operation.
 */
function validate(node: WorkflowJson['nodes'][number], description: INodeTypeDescription) {
	const asNode = node as unknown as INode;
	const issues = NodeHelpers.getNodeParametersIssues(description.properties, asNode, description);
	const resolved = NodeHelpers.getNodeParameters(
		description.properties,
		asNode.parameters,
		true,
		false,
		asNode,
		description,
	);
	const unknown = Object.keys(node.parameters).filter((key) => !(key in (resolved ?? {})));
	return { issues, unknown };
}

describe('versioned Daytona node', () => {
	const node = new Daytona();

	it('defaults new nodes to version 2 and keeps version 1', () => {
		expect(node.description.defaultVersion).toBe(2);
		expect(node.description.name).toBe('daytona');
		expect(Object.keys(node.nodeVersions).sort()).toEqual(['1', '2']);
		expect(node.getNodeType().description.version).toBe(2);
		expect(node.getNodeType(1).description.version).toBe(1);
		expect(node.getNodeType(2).description.version).toBe(2);
	});

	it('version 1 keeps its v0 resources and is marked deprecated', () => {
		const v1 = node.getNodeType(1).description;
		expect(v1.description).toMatch(/^Deprecated \(Daytona v0 API\)/);
		const resources = v1.properties.find((p) => p.name === 'resource')?.options as Array<{
			value: string;
		}>;
		expect(resources.map((r) => r.value)).toEqual([
			'code',
			'file',
			'git',
			'sandbox',
			'snapshot',
			'volume',
		]);
		expect(node.getNodeType(1).methods?.loadOptions).toHaveProperty('getSnapshots');
	});

	it('version 2 replaces Snapshot with Image and adds Pause/Resume', () => {
		const v2 = node.getNodeType(2).description;
		const resources = v2.properties.find((p) => p.name === 'resource')?.options as Array<{
			value: string;
		}>;
		expect(resources.map((r) => r.value)).toEqual([
			'code',
			'file',
			'git',
			'image',
			'sandbox',
			'volume',
		]);
		const sandboxOps = v2.properties.find(
			(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.[0] === 'sandbox',
		)?.options as Array<{ value: string }>;
		expect(sandboxOps.map((o) => o.value)).toEqual([
			'create',
			'delete',
			'get',
			'getMany',
			'getPreviewUrl',
			'pause',
			'resume',
			'start',
			'stop',
		]);
		const imageOps = v2.properties.find(
			(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.[0] === 'image',
		)?.options as Array<{ value: string }>;
		expect(imageOps.map((o) => o.value)).not.toContain('activate');
		expect(node.getNodeType(2).methods?.loadOptions).toHaveProperty('getImages');
	});

	it.each([
		['clone-build-download', v1CloneBuildDownload],
		['run-python-ephemeral', v1RunPythonEphemeral],
		['web-app-with-preview', v1WebAppWithPreview],
	])(
		'a saved version 1 workflow (%s, from 0.1.x) still validates against version 1',
		(_, workflow) => {
			const nodes = daytonaNodes(workflow);
			expect(nodes.length).toBeGreaterThan(0);
			for (const saved of nodes) {
				expect(saved.typeVersion).toBe(1);
				const description = node.getNodeType(saved.typeVersion).description;
				expect(validate(saved, description)).toEqual({ issues: null, unknown: [] });
			}
		},
	);

	it.each([
		['clone-build-download', cloneBuildDownload],
		['run-python-ephemeral', runPythonEphemeral],
		['web-app-with-preview', webAppWithPreview],
	])('the bundled example %s validates against version 2', (_, workflow) => {
		const nodes = daytonaNodes(workflow);
		expect(nodes.length).toBeGreaterThan(0);
		for (const saved of nodes) {
			expect(saved.typeVersion).toBe(2);
			const description = node.getNodeType(2).description;
			expect(validate(saved, description)).toEqual({ issues: null, unknown: [] });
		}
	});

	it('a version 1 workflow does not silently validate as version 2 (parameters changed)', () => {
		const saved = daytonaNodes(v1CloneBuildDownload).find((n) => n.name === 'Create Sandbox')!;
		const { unknown } = validate(saved, node.getNodeType(2).description);
		expect(unknown).toEqual(expect.arrayContaining(['snapshot', 'ephemeral', 'waitUntilStarted']));
	});
});

describe('Daytona API credential', () => {
	const credential = new DaytonaApi();

	function evaluateBaseUrl(baseUrl: unknown): string {
		const expression = String(credential.test.request.baseURL).replace(
			/^=\{\{([\s\S]*)\}\}$/,
			'$1',
		);
		return new Function('$credentials', `return (${expression});`)({ baseUrl }) as string;
	}

	it('keeps the credential type and defaults to the v2 API', () => {
		expect(credential.name).toBe('daytonaApi');
		const baseUrl = credential.properties.find((p) => p.name === 'baseUrl');
		expect(baseUrl?.default).toBe('https://api.daytona.com');
		// Accepted for saved credentials and node version 1; not sent by the credential.
		expect(credential.properties.map((p) => p.name)).toContain('organizationId');
		expect(credential.authenticate.properties.headers).toEqual({
			Authorization: '=Bearer {{$credentials.apiKey}}',
		});
	});

	it('tests against GET /sandboxes/search?limit=1 (absent on the v0 API)', () => {
		expect(credential.test.request.url).toBe('/sandboxes/search');
		expect(credential.test.request.qs).toEqual({ limit: 1 });
	});

	it.each([
		['', 'https://api.daytona.com'],
		[undefined, 'https://api.daytona.com'],
		['https://app.daytona.io/api', 'https://api.daytona.com'],
		['https://app.daytona.io/api/', 'https://api.daytona.com'],
		['https://api.daytona.com', 'https://api.daytona.com'],
		['https://daytona.example.com', 'https://daytona.example.com'],
	])('credential test base URL for %j is %s', (stored, expected) => {
		expect(evaluateBaseUrl(stored)).toBe(expected);
	});
});
