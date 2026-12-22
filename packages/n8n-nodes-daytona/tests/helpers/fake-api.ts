import type {
	IBinaryData,
	IBinaryKeyData,
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	INode,
	INodeExecutionData,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';

import recordedResponses from '../v2/fixtures/recorded-responses.json';

/** Responses recorded from the live v2 API (see tests/v2/fixtures). */
export const recorded = recordedResponses as unknown as Record<
	string,
	{ method: string; path: string; request: unknown; status: number; response: unknown }
>;

export function fixtureAs<T>(name: string): T {
	const entry = recorded[name];
	if (!entry) throw new Error(`no recorded fixture "${name}"`);
	return structuredClone(entry.response) as T;
}

export function fixture(name: string): IDataObject {
	return fixtureAs<IDataObject>(name);
}

export interface FakeCall {
	method: string;
	url: string;
	path: string;
	qs: IDataObject;
	body: unknown;
	headers: Record<string, string>;
	timeout?: number;
}

export type FakeReply =
	| { status: number; body?: unknown; headers?: Record<string, string> }
	| { networkError: string };

export interface FakeRoute {
	method: string;
	/** Matched against the URL path (no host, no query). */
	path: string | RegExp;
	reply: FakeReply | ((call: FakeCall) => FakeReply);
	/** How many calls this route answers (default: unlimited). */
	times?: number;
}

export const API = 'https://api.daytona.com';
export const TOOLBOX = 'https://proxy.ash-1.us-east.daytona.app/toolbox';

class AxiosError extends Error {
	response?: { status: number; data: unknown; headers: Record<string, string> };
	code?: string;
}

/**
 * What n8n's own copy of n8n-workflow throws: a NodeApiError that is not an
 * instance of the package's NodeApiError class, with the status in `httpCode`
 * and the response body in `context.data` (no `cause`).
 */
class ForeignNodeApiError extends Error {
	httpCode: string | null;
	context: { data?: unknown } = {};
	constructor(message: string, httpCode: string | null, data?: unknown) {
		super(message);
		this.name = 'NodeApiError';
		this.httpCode = httpCode;
		if (data && typeof data === 'object') this.context.data = data;
	}
}

/**
 * The error n8n's `httpRequestWithAuthentication` throws: a NodeApiError
 * wrapping axios' error. `foreign` mimics n8n's own n8n-workflow copy (the
 * usual case at runtime); otherwise the package's copy is used.
 */
function n8nError(node: INode, reply: FakeReply, foreign: boolean): Error {
	if ('networkError' in reply) {
		const error = new AxiosError(reply.networkError);
		error.code = reply.networkError;
		return foreign
			? new ForeignNodeApiError(reply.networkError, null)
			: new NodeApiError(node, error as unknown as JsonObject);
	}
	if (foreign) {
		return new ForeignNodeApiError(
			`Request failed with status code ${reply.status}`,
			String(reply.status),
			reply.body,
		);
	}
	const error = new AxiosError(`Request failed with status code ${reply.status}`);
	error.response = { status: reply.status, data: reply.body, headers: reply.headers ?? {} };
	return new NodeApiError(node, error as unknown as JsonObject);
}

export interface FakeContextOptions {
	parameters: Record<string, unknown>;
	routes: FakeRoute[];
	credentials?: IDataObject;
	inputBinary?: IBinaryKeyData;
	typeVersion?: number;
	/** Throw errors like n8n's own n8n-workflow copy (default) or the package's copy. */
	foreignErrors?: boolean;
}

export interface FakeContext {
	ctx: IExecuteFunctions;
	calls: FakeCall[];
}

export function createFakeContext(opts: FakeContextOptions): FakeContext {
	const node: INode = {
		id: 'fake-node',
		name: 'Daytona',
		type: '@daytona/n8n-nodes-daytona.daytona',
		typeVersion: opts.typeVersion ?? 2,
		position: [0, 0],
		parameters: {},
	};
	const calls: FakeCall[] = [];
	const used = new Map<FakeRoute, number>();
	const inputItem: INodeExecutionData = {
		json: {},
		...(opts.inputBinary ? { binary: opts.inputBinary } : {}),
	};

	const request = async (options: IHttpRequestOptions) => {
		const full = new URL(String(options.url));
		const qs = (options.qs ?? {}) as IDataObject;
		const call: FakeCall = {
			method: String(options.method ?? 'GET'),
			url: full.toString(),
			path: full.pathname,
			qs,
			body: options.body,
			headers: (options.headers ?? {}) as Record<string, string>,
			timeout: options.timeout,
		};
		calls.push(call);
		const route = opts.routes.find((candidate) => {
			if (candidate.method !== call.method) return false;
			const matches =
				typeof candidate.path === 'string'
					? candidate.path === full.origin + full.pathname || candidate.path === full.pathname
					: new RegExp(candidate.path.source, candidate.path.flags.replace(/[gy]/g, '')).test(
							full.origin + full.pathname,
						);
			if (!matches) return false;
			return candidate.times === undefined || (used.get(candidate) ?? 0) < candidate.times;
		});
		if (!route) {
			throw new Error(`unexpected request ${call.method} ${call.url} ${JSON.stringify(qs)}`);
		}
		used.set(route, (used.get(route) ?? 0) + 1);
		const reply = typeof route.reply === 'function' ? route.reply(call) : route.reply;
		if ('networkError' in reply || reply.status >= 400) {
			throw n8nError(node, reply, opts.foreignErrors ?? true);
		}
		if (options.returnFullResponse) {
			return { body: reply.body, headers: reply.headers ?? {}, statusCode: reply.status };
		}
		return reply.body;
	};

	const ctx = {
		getNodeParameter: (name: string, _itemIndex: number, defaultValue?: unknown) => {
			const value = opts.parameters[name];
			return value === undefined ? defaultValue : value;
		},
		getCredentials: async () => opts.credentials ?? { apiKey: 'dtn_test', baseUrl: API },
		getNode: () => node,
		getInputData: () => [inputItem],
		continueOnFail: () => false,
		helpers: {
			httpRequestWithAuthentication: async (_type: string, options: IHttpRequestOptions) =>
				await request(options),
			assertBinaryData: (_itemIndex: number, propertyName: string): IBinaryData => {
				const data = inputItem.binary?.[propertyName];
				if (!data) throw new Error(`No binary data on property "${propertyName}"`);
				return data;
			},
			getBinaryDataBuffer: async (_itemIndex: number, propertyName: string) =>
				Buffer.from(inputItem.binary?.[propertyName]?.data ?? '', 'base64'),
			prepareBinaryData: async (binaryData: Buffer, fileName?: string, mimeType?: string) => ({
				data: binaryData.toString('base64'),
				mimeType: mimeType ?? 'application/octet-stream',
				fileName,
			}),
		},
	};
	return { ctx: ctx as unknown as IExecuteFunctions, calls };
}

/** The recorded running sandbox, which carries the toolbox proxy URL. */
export function runningSandboxRoute(sandboxId = 'sbx_test'): FakeRoute {
	return {
		method: 'GET',
		path: `${API}/sandboxes/${sandboxId}`,
		reply: {
			status: 200,
			body: { ...fixture('sandboxRunning'), id: sandboxId, toolbox_proxy_url: TOOLBOX },
		},
	};
}
