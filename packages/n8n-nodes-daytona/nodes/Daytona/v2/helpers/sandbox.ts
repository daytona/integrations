import { randomUUID } from 'crypto';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { NodeApiError, sleep } from 'n8n-workflow';

import {
	API_ENDPOINTS,
	CREATE_TIMEOUT_REASONS,
	LONG_POLL_MAX_MS,
	MAX_LIFETIME_SECONDS,
	TERMINAL_SANDBOX_STATUSES,
	UNPLACED_SANDBOX_STATUSES,
	WAKE_HOLD_MS,
	WAKE_PAUSE_MS,
} from './constants';
import {
	daytonaApiRequest,
	forgetToolboxUrl,
	getErrorBody,
	getHttpStatus,
	holdTimeout,
	isTransientError,
	rememberToolboxUrl,
	toNodeApiError,
} from './transport';
import type {
	CreateSandboxRequest,
	Image,
	NetworkPolicyRequest,
	Sandbox,
	SandboxCreateOperation,
	VolumeMountRequest,
} from './types';

export interface SandboxCreateInput {
	image?: string;
	name?: string;
	persistent: boolean;
	lifetimeSeconds: number;
	idleTimeoutMinutes?: number;
	cpu?: number;
	memoryGiB?: number;
	diskGiB?: number;
	env?: Record<string, string>;
	labels?: Record<string, string>;
	region?: string;
	user?: string;
	networkBlockAll?: boolean;
	networkAllowCidrs?: string[];
	networkAllowDomains?: string[];
	volumes?: VolumeMountRequest[];
	idempotencyKey?: string;
	/** Seconds Daytona may take to place and boot the sandbox before it fails the create. */
	createTimeoutSeconds?: number;
}

export function newIdempotencyKey(): string {
	return `n8n-${randomUUID()}`;
}

const GIB_IN_MIB = 1024;

/**
 * The `POST /sandboxes` body. The lifetime is always explicit: without
 * `lifecycle_policy.timeout_seconds` a non-persistent sandbox is deleted after
 * 300 s. A persistent sandbox stops at the end of its lifetime (the timer
 * restarts on every start); a non-persistent one is deleted.
 */
export function buildCreateSandboxBody(input: SandboxCreateInput): CreateSandboxRequest {
	const onExpiry = input.persistent ? 'stop' : 'delete';
	const lifecycle: CreateSandboxRequest['lifecycle_policy'] = {
		timeout_seconds: Math.min(Math.max(1, Math.floor(input.lifetimeSeconds)), MAX_LIFETIME_SECONDS),
		on_timeout: onExpiry,
	};
	if (input.idleTimeoutMinutes && input.idleTimeoutMinutes > 0) {
		lifecycle.idle_expiry_seconds = Math.round(input.idleTimeoutMinutes * 60);
		lifecycle.on_idle_timeout = onExpiry;
	}

	let network: NetworkPolicyRequest | undefined;
	if (
		input.networkBlockAll ||
		input.networkAllowCidrs?.length ||
		input.networkAllowDomains?.length
	) {
		network = {};
		// An allow list only means something with default deny: the API refuses
		// CIDRs without it (allowed domains imply it).
		if (input.networkBlockAll || input.networkAllowCidrs?.length) network.block_all = true;
		if (input.networkAllowCidrs?.length) network.allow_cidrs = input.networkAllowCidrs;
		if (input.networkAllowDomains?.length) network.allow_domains = input.networkAllowDomains;
	}

	const body: CreateSandboxRequest = {
		lifecycle_policy: lifecycle,
		persistent: input.persistent,
		idempotency_key: input.idempotencyKey ?? newIdempotencyKey(),
		wait_seconds: 0,
	};
	if (input.image) body.image = input.image;
	if (input.name) body.name = input.name;
	if (input.cpu && input.cpu > 0) body.cpu = input.cpu;
	if (input.memoryGiB && input.memoryGiB > 0)
		body.memory_mib = Math.round(input.memoryGiB * GIB_IN_MIB);
	if (input.diskGiB && input.diskGiB > 0) body.disk_mib = Math.round(input.diskGiB * GIB_IN_MIB);
	if (input.env && Object.keys(input.env).length > 0) body.env = input.env;
	if (input.labels && Object.keys(input.labels).length > 0) body.labels = input.labels;
	if (input.region) body.region_id = input.region;
	if (input.user) body.user = input.user;
	if (network) body.network_policy = network;
	if (input.volumes?.length) body.volumes = input.volumes;
	if (input.createTimeoutSeconds) body.create_timeout_seconds = input.createTimeoutSeconds;
	return body;
}

/** Drop the one-time sandbox access token from the create response; it never leaves the node. */
export function withoutSecrets(sandbox: SandboxCreateOperation): Sandbox {
	const copy = { ...sandbox } as IDataObject;
	delete copy.access_token;
	delete copy.access_token_expires_at;
	return copy as unknown as Sandbox;
}

/**
 * `POST /sandboxes`. A 5xx or a dropped connection is retried with the same
 * idempotency key (body field and `Idempotency-Key` header), so a retry of a
 * create that did land returns that sandbox instead of a second one.
 */
export async function createSandbox(
	this: IExecuteFunctions,
	body: CreateSandboxRequest,
): Promise<Sandbox> {
	const created = (await daytonaApiRequest.call(
		this,
		'POST',
		API_ENDPOINTS.sandbox.create,
		body as unknown as IDataObject,
		{ retry: true, headers: { 'Idempotency-Key': body.idempotency_key } },
	)) as SandboxCreateOperation;
	rememberToolboxUrl(this, created.id, created.toolbox_proxy_url);
	return withoutSecrets(created);
}

/** The error of a sandbox that ended in `deleted`, `failed` or `lost` instead of `target`. */
function terminalStatusError(ctx: IExecuteFunctions, sandbox: Sandbox, target: string) {
	const { error, status } = sandbox;
	const explained = error ? CREATE_TIMEOUT_REASONS[error] : undefined;
	const reason = explained ? `${explained} (${error})` : error;
	return new NodeApiError(ctx.getNode(), {
		message: `Sandbox "${sandbox.id}" is ${status}${reason ? `: ${reason}` : ''} (waited for "${target}").`,
	});
}

export interface WaitForStatusOptions {
	timeoutMs: number;
}

/**
 * Wait until the sandbox reports `target`, with the server long-poll
 * (`GET /sandboxes/{id}?wait_exact=<target>&timeout_ms<=60000`) in a loop: one
 * read can lag a transition, so a single read is never trusted. A terminal
 * status other than the target (`deleted`, `failed`, `lost`) ends the wait with
 * an error. When waiting for `deleted`, a 404 counts as deleted.
 */
export async function waitForSandboxStatus(
	this: IExecuteFunctions,
	sandboxId: string,
	target: string,
	{ timeoutMs }: WaitForStatusOptions,
): Promise<Sandbox> {
	const deadline = Date.now() + timeoutMs;
	let last: Sandbox | undefined;
	for (;;) {
		const remaining = deadline - Date.now();
		const hold = Math.max(1, Math.min(remaining, LONG_POLL_MAX_MS));
		let sandbox: Sandbox;
		try {
			sandbox = (await daytonaApiRequest.call(
				this,
				'GET',
				API_ENDPOINTS.sandbox.get(sandboxId),
				undefined,
				{
					qs: { wait_exact: target, timeout_ms: hold },
					retry: true,
					deadline,
					timeoutMs: holdTimeout(hold),
				},
			)) as Sandbox;
		} catch (error) {
			if (target === 'deleted' && getHttpStatus(error) === 404) {
				return { id: sandboxId, status: 'deleted' };
			}
			// A transient failure once the budget is spent ends as a timeout.
			if (isTransientError(error) && Date.now() >= deadline - 1000) break;
			throw toNodeApiError(this, error);
		}
		last = sandbox;
		if (sandbox.status === target) return sandbox;
		if (TERMINAL_SANDBOX_STATUSES.includes(sandbox.status)) {
			throw terminalStatusError(this, sandbox, target);
		}
		if (Date.now() >= deadline) break;
		// The hold returned early without the target (e.g. a lagging read): pause briefly.
		if (Date.now() < deadline - 1000) await sleep(500);
	}
	throw new NodeApiError(this.getNode(), {
		message: `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for sandbox "${sandboxId}" to be ${target}. Last status: "${last?.status ?? 'unknown'}".${
			last && UNPLACED_SANDBOX_STATUSES.includes(last.status)
				? ' It still waits for capacity and starts when some frees up; delete it to cancel.'
				: ''
		}`,
	});
}

/** An accepted start or resume to follow until it ends. */
export interface Wake {
	verb: string;
	/**
	 * The sandbox's version at acceptance: reads below it are from before the request.
	 * Without one, only a start that was seen pending can be told to have ended.
	 */
	version?: number;
}

/**
 * Wait until an accepted start or resume has the sandbox `running`. Without
 * free capacity it waits on the server: `start_pending` stays true, whatever the
 * status (`stopped` included). When none frees up in time, the sandbox is back
 * at rest with `last_error: "QUEUE_TIMEOUT"`, which `wait_exact=running` alone
 * would sit out.
 */
export async function waitForWake(
	this: IExecuteFunctions,
	sandboxId: string,
	{ verb, version }: Wake,
	{ timeoutMs }: WaitForStatusOptions,
): Promise<Sandbox> {
	const deadline = Date.now() + timeoutMs;
	let pending = version !== undefined;
	for (;;) {
		const hold = Math.max(1, Math.min(deadline - Date.now(), WAKE_HOLD_MS));
		let sandbox: Sandbox;
		try {
			sandbox = (await daytonaApiRequest.call(
				this,
				'GET',
				API_ENDPOINTS.sandbox.get(sandboxId),
				undefined,
				{
					qs: { wait: 'running', timeout_ms: hold },
					retry: true,
					deadline,
					timeoutMs: holdTimeout(hold),
				},
			)) as Sandbox;
		} catch (error) {
			// A transient failure once the budget is spent ends as a timeout.
			if (isTransientError(error) && Date.now() >= deadline - 1000) break;
			throw toNodeApiError(this, error);
		}
		const atRest = sandbox.status === 'stopped' || sandbox.status === 'paused';
		const fenced = version !== undefined && sandbox.version !== undefined;
		if (!fenced || sandbox.version! >= version!) {
			if (sandbox.status === 'running') return sandbox;
			if (TERMINAL_SANDBOX_STATUSES.includes(sandbox.status)) {
				throw terminalStatusError(this, sandbox, 'running');
			}
			// A read known to be from after the request, or after a pending one, settles it.
			const conclusive = fenced || pending;
			// A read that leaves the field out says nothing about it.
			if (sandbox.start_pending !== undefined) pending = sandbox.start_pending === true;
			if (atRest && !pending && conclusive) {
				throw new NodeApiError(this.getNode(), {
					message:
						sandbox.last_error === 'QUEUE_TIMEOUT'
							? `Sandbox "${sandboxId}" did not ${verb}: Daytona found no free capacity in time (QUEUE_TIMEOUT). It is ${sandbox.status} with its data kept; ${verb} it again later, or with a longer Queue Timeout.`
							: `Sandbox "${sandboxId}" did not ${verb}: it is ${sandbox.status} again${sandbox.error ? ` (${sandbox.error})` : ''}.`,
				});
			}
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		await sleep(Math.min(remaining, atRest ? WAKE_PAUSE_MS : 500));
	}
	throw new NodeApiError(this.getNode(), {
		message: `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for sandbox "${sandboxId}" to be running.${
			pending
				? ' The request still stands: the sandbox starts when capacity frees up. Stop it to cancel.'
				: ''
		}`,
	});
}

/** Reads that look for the start behind a 409, and the pause between them. */
const PENDING_WAKE_READS = 3;
const PENDING_WAKE_PAUSE_MS = 500;

/**
 * The start or resume `sandboxId` already has pending, if any. A read can lag
 * behind it, so a sandbox that still reads at rest is read again. A lookup that
 * fails finds none: the caller then reports the 409, which is the answer to the
 * request that was made.
 */
export async function pendingWake(
	this: IExecuteFunctions,
	sandboxId: string,
): Promise<Sandbox | undefined> {
	try {
		for (let read = 1; ; read++) {
			const sandbox = (await daytonaApiRequest.call(
				this,
				'GET',
				API_ENDPOINTS.sandbox.get(sandboxId),
				undefined,
				{ retry: true },
			)) as Sandbox;
			if (sandbox.start_pending) return sandbox;
			const atRest = sandbox.status === 'stopped' || sandbox.status === 'paused';
			if (!atRest || read >= PENDING_WAKE_READS) return undefined;
			await sleep(PENDING_WAKE_PAUSE_MS);
		}
	} catch {
		return undefined;
	}
}

/**
 * Wait until an image is `ready` with `GET /images/{id}?wait=ready` in a loop.
 * The read is retried on 5xx and dropped connections (it answers a transient
 * 502 now and then).
 */
export async function waitForImageReady(
	this: IExecuteFunctions,
	imageId: string,
	{ timeoutMs }: WaitForStatusOptions,
): Promise<Image> {
	const deadline = Date.now() + timeoutMs;
	let last: Image | undefined;
	for (;;) {
		const remaining = deadline - Date.now();
		const hold = Math.max(1, Math.min(remaining, LONG_POLL_MAX_MS));
		let image: Image;
		try {
			image = (await daytonaApiRequest.call(
				this,
				'GET',
				API_ENDPOINTS.image.get(imageId),
				undefined,
				{
					qs: { wait: 'ready', timeout_ms: hold },
					retry: true,
					deadline,
					timeoutMs: holdTimeout(hold),
				},
			)) as Image;
		} catch (error) {
			// A transient failure once the budget is spent ends as a timeout.
			if (isTransientError(error) && Date.now() >= deadline - 1000) break;
			throw toNodeApiError(this, error);
		}
		last = image;
		if (image.status === 'ready') return image;
		if (image.status === 'failed' || image.status === 'error') {
			throw new NodeApiError(this.getNode(), {
				message: `Image "${image.name ?? imageId}" failed to build${image.error ? `: ${image.error}` : ''}.`,
			});
		}
		if (Date.now() >= deadline) break;
		if (Date.now() < deadline - 1000) await sleep(500);
	}
	throw new NodeApiError(this.getNode(), {
		message: `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for image "${imageId}" to be ready. Last status: "${last?.status ?? 'unknown'}".`,
	});
}

/**
 * Register a registry image (`POST /images {source: {type: 'registry', ref}}`)
 * and wait until it is ready. A registry reference is not a sandbox create
 * source in v2. An unnamed pull of the same reference returns the same image,
 * so the request is safe to retry.
 */
export async function pullRegistryImage(
	this: IExecuteFunctions,
	ref: string,
	{ timeoutMs, region }: WaitForStatusOptions & { region?: string },
): Promise<Image> {
	const body: IDataObject = { source: { type: 'registry', ref } };
	if (region) body.region_id = region;
	const accepted = (await daytonaApiRequest.call(this, 'POST', API_ENDPOINTS.image.create, body, {
		retry: true,
	})) as { id: string };
	return await waitForImageReady.call(this, accepted.id, { timeoutMs });
}

export interface EphemeralSandboxOptions {
	image?: string;
	/** Budget for the sandbox to reach `running`. */
	startTimeoutMs: number;
	/** How long the work inside the sandbox may take; sets the lifetime. */
	workTimeoutMs: number;
}

/** Margin on top of the start and work budgets before the platform deletes the sandbox. */
const EPHEMERAL_LIFETIME_MARGIN_SECONDS = 300;

/**
 * A non-persistent sandbox for one Code operation. It is deleted by the node
 * afterwards, and by the platform at the end of its lifetime if that fails.
 */
export async function createEphemeralSandbox(
	this: IExecuteFunctions,
	options: EphemeralSandboxOptions,
): Promise<Sandbox> {
	const lifetimeSeconds = Math.min(
		Math.ceil((options.startTimeoutMs + options.workTimeoutMs) / 1000) +
			EPHEMERAL_LIFETIME_MARGIN_SECONDS,
		MAX_LIFETIME_SECONDS,
	);
	const created = await createSandbox.call(
		this,
		buildCreateSandboxBody({ image: options.image, persistent: false, lifetimeSeconds }),
	);
	if (created.status === 'running') return created;
	try {
		return await waitForSandboxStatus.call(this, created.id, 'running', {
			timeoutMs: options.startTimeoutMs,
		});
	} catch (error) {
		await safeDeleteSandbox.call(this, created.id);
		throw toNodeApiError(this, error);
	}
}

/** How long the cleanup of an ephemeral sandbox waits for the deletion to finish. */
const CLEANUP_WAIT_MS = 60_000;

/**
 * Delete a sandbox without throwing. With `wait`, also wait until it is
 * `deleted` (deletion is asynchronous), so repeated runs do not pile up
 * sandboxes that are still being deleted.
 */
export async function safeDeleteSandbox(
	this: IExecuteFunctions,
	sandboxId: string,
	{ wait = false }: { wait?: boolean } = {},
): Promise<{ deleted: boolean; error?: string }> {
	try {
		await daytonaApiRequest.call(
			this,
			'DELETE',
			API_ENDPOINTS.sandbox.delete(sandboxId),
			undefined,
			{
				retry: true,
			},
		);
		if (wait) {
			await waitForSandboxStatus.call(this, sandboxId, 'deleted', { timeoutMs: CLEANUP_WAIT_MS });
		}
		return { deleted: true };
	} catch (error) {
		if (getHttpStatus(error) === 404) return { deleted: true };
		return { deleted: false, error: (error as Error).message };
	} finally {
		forgetToolboxUrl(this, sandboxId);
	}
}

/** `409 CONFLICT` from a lifecycle call, with Daytona's explanation. */
export function conflictMessage(error: unknown): string | undefined {
	if (getHttpStatus(error) !== 409) return undefined;
	return getErrorBody(error)?.message;
}
