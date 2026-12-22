export const CREDENTIAL_TYPE = 'daytonaApi';

/** Daytona v2 control plane. */
export const DEFAULT_BASE_URL = 'https://api.daytona.com';

/**
 * Base URLs of the Daytona v0 API that a saved credential may still hold (the
 * credential default before 1.0.0). Version 2 reads them as unset.
 */
export const LEGACY_BASE_URLS = ['https://app.daytona.io/api', 'https://app.daytona.io'];

const id = (value: string) => encodeURIComponent(value);

export const API_ENDPOINTS = {
	sandbox: {
		create: '/sandboxes',
		search: '/sandboxes/search',
		get: (sandboxId: string) => `/sandboxes/${id(sandboxId)}`,
		delete: (sandboxId: string) => `/sandboxes/${id(sandboxId)}`,
		start: (sandboxId: string) => `/sandboxes/${id(sandboxId)}/start`,
		stop: (sandboxId: string) => `/sandboxes/${id(sandboxId)}/stop`,
		pause: (sandboxId: string) => `/sandboxes/${id(sandboxId)}/pause`,
		resume: (sandboxId: string) => `/sandboxes/${id(sandboxId)}/resume`,
		port: (sandboxId: string, port: number) => `/sandboxes/${id(sandboxId)}/ports/${port}`,
		previewUrl: (sandboxId: string, port: number) =>
			`/sandboxes/${id(sandboxId)}/ports/${port}/preview-url`,
		signedPreviewUrl: (sandboxId: string, port: number) =>
			`/sandboxes/${id(sandboxId)}/ports/${port}/signed-preview-urls`,
	},
	image: {
		create: '/images',
		search: '/images/search',
		get: (imageId: string) => `/images/${id(imageId)}`,
		delete: (imageId: string) => `/images/${id(imageId)}`,
	},
	volume: {
		create: '/volumes',
		search: '/volumes/search',
		get: (volumeId: string) => `/volumes/${id(volumeId)}`,
		delete: (volumeId: string) => `/volumes/${id(volumeId)}`,
	},
};

/**
 * Toolbox routes, appended to `{toolbox_proxy_url}/{sandboxId}`. The proxy URL
 * comes back in the create response and in `GET /sandboxes/{id}`; it already
 * ends in `/toolbox`.
 */
export const TOOLBOX_ENDPOINTS = {
	processes: '/processes',
	process: (processId: string) => `/processes/${id(processId)}`,
	processWait: (processId: string) => `/processes/${id(processId)}/wait`,
	processLogs: (processId: string) => `/processes/${id(processId)}/logs`,
	processSignals: (processId: string) => `/processes/${id(processId)}/signals`,
	sessions: '/sessions',
	session: (sessionId: string) => `/sessions/${id(sessionId)}`,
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

/** Long-poll chunk for `GET {toolbox}/processes/{id}/wait`, kept under common proxy idle timeouts. */
export const PROCESS_WAIT_CHUNK_MS = 55_000;

/** Slack added to the HTTP timeout of a held request, on top of the hold itself. */
export const HOLD_SLACK_MS = 15_000;

/** Statuses after which a sandbox never changes again. */
export const TERMINAL_SANDBOX_STATUSES = ['deleted', 'failed', 'lost'];

/** Retries of a transient failure (5xx, 429, dropped connection) on a request that is safe to repeat. */
export const RETRY_ATTEMPTS = 4;
export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_DELAY_MS = 8_000;
