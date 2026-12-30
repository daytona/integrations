import { pathSegment } from '../../shared/path';

export const CREDENTIAL_TYPE = 'daytonaApi';

/** Daytona v2 control plane. */
export const DEFAULT_BASE_URL = 'https://api.daytona.com';

/**
 * Base URLs of the Daytona v0 API that a saved credential may still hold (the
 * credential default before 1.0.0). Version 2 reads them as unset.
 */
export const LEGACY_BASE_URLS = ['https://app.daytona.io/api', 'https://app.daytona.io'];

export const API_ENDPOINTS = {
	sandbox: {
		create: '/sandboxes',
		search: '/sandboxes/search',
		get: (sandboxId: string) => `/sandboxes/${pathSegment(sandboxId)}`,
		delete: (sandboxId: string) => `/sandboxes/${pathSegment(sandboxId)}`,
		start: (sandboxId: string) => `/sandboxes/${pathSegment(sandboxId)}/start`,
		stop: (sandboxId: string) => `/sandboxes/${pathSegment(sandboxId)}/stop`,
		pause: (sandboxId: string) => `/sandboxes/${pathSegment(sandboxId)}/pause`,
		resume: (sandboxId: string) => `/sandboxes/${pathSegment(sandboxId)}/resume`,
		port: (sandboxId: string, port: number) => `/sandboxes/${pathSegment(sandboxId)}/ports/${pathSegment(port)}`,
		previewUrl: (sandboxId: string, port: number) =>
			`/sandboxes/${pathSegment(sandboxId)}/ports/${pathSegment(port)}/preview-url`,
		signedPreviewUrl: (sandboxId: string, port: number) =>
			`/sandboxes/${pathSegment(sandboxId)}/ports/${pathSegment(port)}/signed-preview-urls`,
	},
	image: {
		create: '/images',
		search: '/images/search',
		get: (imageId: string) => `/images/${pathSegment(imageId)}`,
		delete: (imageId: string) => `/images/${pathSegment(imageId)}`,
	},
	volume: {
		create: '/volumes',
		search: '/volumes/search',
		get: (volumeId: string) => `/volumes/${pathSegment(volumeId)}`,
		delete: (volumeId: string) => `/volumes/${pathSegment(volumeId)}`,
	},
};

/**
 * Toolbox routes, appended to `{toolbox_proxy_url}/{sandboxId}`. The proxy URL
 * comes back in the create response and in `GET /sandboxes/{id}`; it already
 * ends in `/toolbox`.
 */
export const TOOLBOX_ENDPOINTS = {
	processes: '/processes',
	process: (processId: string) => `/processes/${pathSegment(processId)}`,
	processWait: (processId: string) => `/processes/${pathSegment(processId)}/wait`,
	processLogs: (processId: string) => `/processes/${pathSegment(processId)}/logs`,
	processSignals: (processId: string) => `/processes/${pathSegment(processId)}/signals`,
	sessions: '/sessions',
	session: (sessionId: string) => `/sessions/${pathSegment(sessionId)}`,
	files: {
		upload: '/files/upload',
		download: '/files/download',
		list: '/files',
		delete: '/files',
		folder: '/files/folder',
		move: '/files/move',
	},
	git: {
		clone: '/git/clone',
		status: '/git/status',
		add: '/git/add',
		commit: '/git/commit',
		push: '/git/push',
		pull: '/git/pull',
		checkout: '/git/checkout',
	},
};

/** The longest lifetime (`lifecycle_policy.timeout_seconds`) an organization plan allows. */
export const MAX_LIFETIME_SECONDS = 86_400;

/** Server-side long-poll cap of `GET /sandboxes/{id}?wait_exact=` and `GET /images/{id}?wait=`. */
export const LONG_POLL_MAX_MS = 60_000;

/** The longest time (seconds) Daytona keeps a create, start or resume waiting for capacity. */
export const MAX_QUEUE_TIMEOUT_SECONDS = 86_400;

/**
 * Hold of a read that follows a start or resume. The server does not end a
 * `wait=running` hold when a resume gives up and the sandbox is `paused` again,
 * so the holds stay short.
 */
export const WAKE_HOLD_MS = 5_000;

/** Pause between those reads while the sandbox still rests, waiting for capacity. */
export const WAKE_PAUSE_MS = 2_000;

/** Long-poll chunk for `GET {toolbox}/processes/{id}/wait`, kept under common proxy idle timeouts. */
export const PROCESS_WAIT_CHUNK_MS = 55_000;

/** Slack added to the HTTP timeout of a held request, on top of the hold itself. */
export const HOLD_SLACK_MS = 15_000;

/** Statuses after which a sandbox never changes again. */
export const TERMINAL_SANDBOX_STATUSES = ['deleted', 'failed', 'lost'];

/** Statuses of a new sandbox that does not run yet. */
export const UNPLACED_SANDBOX_STATUSES = ['queued', 'pending'];

/** `error` codes of a sandbox whose create timed out (status `failed`). */
export const CREATE_TIMEOUT_REASONS: Record<string, string> = {
	queue_timed_out: 'Daytona found no free capacity for it in time',
	boot_timed_out: 'it was placed but did not finish booting in time',
	image_build_timed_out: 'the image build it waited for timed out',
};

/** Retries of a transient failure (5xx, 429, dropped connection) on a request that is safe to repeat. */
export const RETRY_ATTEMPTS = 4;
export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_DELAY_MS = 8_000;
