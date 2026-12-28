import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, sleep } from 'n8n-workflow';

import { pathSegment } from '../../shared/path';
import {
	API_ENDPOINTS,
	CREDENTIAL_TYPE,
	DEFAULT_BASE_URL,
	HOLD_SLACK_MS,
	LEGACY_BASE_URLS,
	RETRY_ATTEMPTS,
	RETRY_BASE_DELAY_MS,
	RETRY_MAX_DELAY_MS,
	TOOLBOX_ENDPOINTS,
} from './constants';
import type { Sandbox } from './types';

type RequestContext = IExecuteFunctions | ILoadOptionsFunctions;

/**
 * The credential's base URL for the v2 API. An empty value or the old v0
 * default (`https://app.daytona.io/api`, stored by credentials created before
 * 1.0.0) means the Daytona Cloud v2 API.
 */
export function normalizeBaseUrl(raw: unknown): string {
	const value = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
	if (!value) return DEFAULT_BASE_URL;
	if (LEGACY_BASE_URLS.includes(value.toLowerCase())) return DEFAULT_BASE_URL;
	return value;
}

async function resolveBaseUrl(ctx: RequestContext): Promise<string> {
	const credentials = await ctx.getCredentials(CREDENTIAL_TYPE);
	return normalizeBaseUrl(credentials.baseUrl);
}

interface ErrorShape {
	httpCode?: unknown;
	status?: unknown;
	statusCode?: unknown;
	code?: unknown;
	message?: unknown;
	response?: { status?: unknown; statusCode?: unknown; data?: unknown; body?: unknown };
	cause?: unknown;
	context?: { data?: unknown };
	error?: unknown;
}

function asStatus(value: unknown): number | undefined {
	const status = typeof value === 'string' ? Number(value) : value;
	return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
		? status
		: undefined;
}

/** The HTTP status of a failed request, whichever layer (n8n, axios, test fake) wrapped it. */
export function getHttpStatus(error: unknown): number | undefined {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current && typeof current === 'object' && !seen.has(current)) {
		seen.add(current);
		const e = current as ErrorShape;
		const status =
			asStatus(e.httpCode) ??
			asStatus(e.response?.status) ??
			asStatus(e.response?.statusCode) ??
			asStatus(e.statusCode) ??
			asStatus(e.status);
		if (status !== undefined) return status;
		current = e.cause;
	}
	return undefined;
}

function parseMaybeJson(value: unknown): unknown {
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

export interface DaytonaErrorBody {
	code?: string;
	message?: string;
	retry_after_seconds?: number | null;
	trace_id?: string | null;
	[k: string]: unknown;
}

/** The Daytona error envelope (`{code, message, source, ...}`) of a failed request, when present. */
export function getErrorBody(error: unknown): DaytonaErrorBody | undefined {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current && typeof current === 'object' && !seen.has(current)) {
		seen.add(current);
		const e = current as ErrorShape;
		for (const candidate of [e.response?.data, e.response?.body, e.context?.data, e.error]) {
			const parsed = parseMaybeJson(candidate);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				const body = parsed as DaytonaErrorBody;
				if (typeof body.code === 'string' || typeof body.message === 'string') return body;
			}
		}
		current = e.cause;
	}
	return undefined;
}

/** 5xx, 429 and failures without any HTTP response (dropped connection, socket timeout). */
export function isTransientError(error: unknown): boolean {
	const status = getHttpStatus(error);
	if (status === undefined) return true;
	// A quota (`429 LIMIT_EXCEEDED`) does not clear by waiting, and 501 is permanent.
	if (status === 429) return getErrorBody(error)?.code !== 'LIMIT_EXCEEDED';
	return status >= 500 && status !== 501;
}

function retryDelayMs(error: unknown, attempt: number): number {
	const retryAfter = getErrorBody(error)?.retry_after_seconds;
	if (typeof retryAfter === 'number' && retryAfter > 0) {
		return Math.min(retryAfter * 1000, RETRY_MAX_DELAY_MS);
	}
	return Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);
}

/**
 * Wrap a failed request in a NodeApiError whose message carries Daytona's own
 * explanation (`code: message`) instead of n8n's generic text for the status.
 */
export function toNodeApiError(
	ctx: RequestContext,
	error: unknown,
	overrides: { message?: string; description?: string } = {},
): NodeApiError {
	const body = getErrorBody(error);
	const status = getHttpStatus(error);
	const daytonaMessage =
		body?.message && body.code ? `${body.code}: ${body.message}` : body?.message;
	const message =
		overrides.message ??
		(daytonaMessage
			? `Daytona API error${status !== undefined ? ` ${status}` : ''}: ${daytonaMessage}`
			: undefined);
	const description = [
		overrides.description,
		body?.trace_id ? `Trace ID: ${body.trace_id}` : undefined,
	]
		.filter((part): part is string => Boolean(part))
		.join('\n');

	// NodeApiError's constructor returns an existing NodeApiError unchanged, so
	// adjust the instance instead of passing overrides to it.
	const apiError =
		error instanceof NodeApiError
			? error
			: new NodeApiError(ctx.getNode(), (error ?? {}) as JsonObject, {
					httpCode: status !== undefined ? String(status) : undefined,
				});
	if (message) apiError.message = message;
	if (description) apiError.description = description;
	// Wrapping an error from another copy of n8n-workflow (n8n's own) drops its
	// cause, so keep Daytona's error body where getErrorBody() finds it.
	if (body && apiError.context.data === undefined) apiError.context.data = body;
	return apiError;
}

export interface RequestOptions {
	qs?: IDataObject;
	headers?: Record<string, string>;
	/** Retry transient failures. Only for requests that are safe to repeat. */
	retry?: boolean;
	/** HTTP timeout for requests the server holds open (long-polls). */
	timeoutMs?: number;
	/** Epoch ms after which no retry is started (the caller's own deadline). */
	deadline?: number;
	/** Extra n8n request options (encoding, returnFullResponse, ...). */
	extra?: Partial<IHttpRequestOptions>;
}

async function sendWithRetry(
	ctx: RequestContext,
	options: IHttpRequestOptions,
	retry: boolean | undefined,
	deadline?: number,
): Promise<unknown> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await ctx.helpers.httpRequestWithAuthentication.call(ctx, CREDENTIAL_TYPE, options);
		} catch (error) {
			const delay = retryDelayMs(error, attempt);
			const inBudget = deadline === undefined || Date.now() + delay < deadline;
			if (retry && attempt < RETRY_ATTEMPTS && inBudget && isTransientError(error)) {
				await sleep(delay);
				continue;
			}
			throw toNodeApiError(ctx, error);
		}
	}
}

function buildOptions(
	method: IHttpRequestMethods,
	url: string,
	body: IDataObject | IDataObject[] | Buffer | FormData | undefined,
	opts: RequestOptions,
): IHttpRequestOptions {
	const options: IHttpRequestOptions = {
		method,
		url,
		qs: opts.qs ?? {},
		json: true,
		...(opts.headers ? { headers: opts.headers } : {}),
		...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
		...(opts.extra ?? {}),
	};
	if (body !== undefined) options.body = body;
	return options;
}

/** A request to the v2 control plane (`https://api.daytona.com`). */
export async function daytonaApiRequest<T = unknown>(
	this: RequestContext,
	method: IHttpRequestMethods,
	endpoint: string,
	body?: IDataObject | IDataObject[],
	opts: RequestOptions = {},
): Promise<T> {
	const baseUrl = await resolveBaseUrl(this);
	const options = buildOptions(method, `${baseUrl}${endpoint}`, body, opts);
	try {
		return (await sendWithRetry(this, options, opts.retry, opts.deadline)) as T;
	} catch (error) {
		throw toNodeApiError(this, error);
	}
}

// Toolbox base URLs per execution context, so one execution reads each sandbox once.
const toolboxUrlCacheByContext = new WeakMap<object, Map<string, string>>();

function toolboxCache(ctx: IExecuteFunctions): Map<string, string> {
	let cache = toolboxUrlCacheByContext.get(ctx);
	if (!cache) {
		cache = new Map();
		toolboxUrlCacheByContext.set(ctx, cache);
	}
	return cache;
}

/**
 * `{toolbox_proxy_url}/{sandboxId}`. The proxy URL is regional and stays the
 * same across stop/start; a `{sandboxId}` placeholder in it is expanded.
 */
export function scopedToolboxUrl(proxyUrl: string, sandboxId: string): string {
	const trimmed = proxyUrl.trim().replace(/\/+$/, '');
	const encoded = pathSegment(sandboxId);
	if (trimmed.includes('{sandboxId}') || trimmed.includes('{sandbox_id}')) {
		return trimmed.split('{sandboxId}').join(encoded).split('{sandbox_id}').join(encoded);
	}
	return `${trimmed}/${encoded}`;
}

export function rememberToolboxUrl(
	ctx: IExecuteFunctions,
	sandboxId: string,
	proxyUrl: string | null | undefined,
): void {
	if (proxyUrl) toolboxCache(ctx).set(sandboxId, scopedToolboxUrl(proxyUrl, sandboxId));
}

export function forgetToolboxUrl(ctx: IExecuteFunctions, sandboxId: string): void {
	toolboxUrlCacheByContext.get(ctx)?.delete(sandboxId);
}

async function getToolboxBase(this: IExecuteFunctions, sandboxId: string): Promise<string> {
	const cached = toolboxCache(this).get(sandboxId);
	if (cached) return cached;

	const sandbox = (await daytonaApiRequest.call(
		this,
		'GET',
		API_ENDPOINTS.sandbox.get(sandboxId),
		undefined,
		{ retry: true },
	)) as Sandbox;
	if (!sandbox?.toolbox_proxy_url) {
		throw new NodeApiError(this.getNode(), {
			message: `Sandbox "${sandboxId}" has no toolbox URL (status: ${sandbox?.status ?? 'unknown'}).`,
		});
	}
	const base = scopedToolboxUrl(sandbox.toolbox_proxy_url, sandboxId);
	toolboxCache(this).set(sandboxId, base);
	return base;
}

function toolboxError(ctx: IExecuteFunctions, sandboxId: string, error: unknown): NodeApiError {
	const body = getErrorBody(error);
	if (getHttpStatus(error) === 409 && body?.code === 'SANDBOX_NOT_RUNNING') {
		return toNodeApiError(ctx, error, {
			message: `Sandbox "${sandboxId}" is not running. Start or resume it first.`,
			description: body.message,
		});
	}
	return toNodeApiError(ctx, error);
}

/** A request to a sandbox's toolbox (`{toolbox_proxy_url}/{sandboxId}{path}`). */
export async function daytonaToolboxRequest<T = unknown>(
	this: IExecuteFunctions,
	sandboxId: string,
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject | IDataObject[],
	opts: RequestOptions = {},
): Promise<T> {
	const base = await getToolboxBase.call(this, sandboxId);
	const options = buildOptions(method, `${base}${path}`, body, opts);
	try {
		return (await sendWithRetry(this, options, opts.retry, opts.deadline)) as T;
	} catch (error) {
		throw toolboxError(this, sandboxId, error);
	}
}

export interface UploadFileInput {
	buffer: Buffer;
	filename: string;
	mimeType: string;
}

export async function daytonaToolboxUploadFile(
	this: IExecuteFunctions,
	sandboxId: string,
	remotePath: string,
	file: UploadFileInput,
): Promise<void> {
	const base = await getToolboxBase.call(this, sandboxId);
	const formData = new FormData();
	formData.append(
		'file',
		new Blob([new Uint8Array(file.buffer)], { type: file.mimeType }),
		file.filename,
	);
	const options: IHttpRequestOptions = {
		method: 'POST',
		url: `${base}${TOOLBOX_ENDPOINTS.files.upload}`,
		qs: { path: remotePath },
		body: formData,
	};
	try {
		await sendWithRetry(this, options, false);
	} catch (error) {
		throw toolboxError(this, sandboxId, error);
	}
}

export interface DownloadFileResult {
	buffer: Buffer;
	mimeType: string;
	headers: IDataObject;
}

export async function daytonaToolboxDownloadFile(
	this: IExecuteFunctions,
	sandboxId: string,
	remotePath: string,
): Promise<DownloadFileResult> {
	const base = await getToolboxBase.call(this, sandboxId);
	const options: IHttpRequestOptions = {
		method: 'GET',
		url: `${base}${TOOLBOX_ENDPOINTS.files.download}`,
		qs: { path: remotePath },
		encoding: 'arraybuffer',
		returnFullResponse: true,
	};
	try {
		const response = (await sendWithRetry(this, options, true)) as {
			body: ArrayBuffer | Buffer;
			headers: IDataObject;
		};
		const buffer = Buffer.isBuffer(response.body)
			? response.body
			: Buffer.from(response.body as ArrayBuffer);
		const contentType =
			(response.headers['content-type'] as string | undefined) ?? 'application/octet-stream';
		return {
			buffer,
			mimeType: contentType.split(';')[0].trim(),
			headers: response.headers,
		};
	} catch (error) {
		throw toolboxError(this, sandboxId, error);
	}
}

/** The HTTP timeout for a request the server may hold for `holdMs`. */
export function holdTimeout(holdMs: number): number {
	return holdMs + HOLD_SLACK_MS;
}
