// Wire shapes of the Daytona v2 API (snake_case control plane, camelCase toolbox).
// Only the fields the node reads are typed; outputs pass the full objects through.

export type LifecycleAction = 'stop' | 'pause' | 'delete';

export interface LifecyclePolicyRequest {
	timeout_seconds?: number;
	on_timeout?: LifecycleAction;
	idle_expiry_seconds?: number;
	on_idle_timeout?: LifecycleAction;
}

export interface NetworkPolicyRequest {
	block_all?: boolean;
	allow_cidrs?: string[];
	allow_domains?: string[];
}

export interface VolumeMountRequest {
	volume: string;
	mount_path: string;
	subpath?: string;
	read_only?: boolean;
}

export interface CreateSandboxRequest {
	image?: string;
	name?: string;
	persistent?: boolean;
	lifecycle_policy: LifecyclePolicyRequest;
	cpu?: number;
	memory_mib?: number;
	disk_mib?: number;
	env?: Record<string, string>;
	labels?: Record<string, string>;
	region_id?: string;
	user?: string;
	network_policy?: NetworkPolicyRequest;
	volumes?: VolumeMountRequest[];
	idempotency_key: string;
	wait_seconds: number;
	create_timeout_seconds?: number;
}

export interface Sandbox {
	id: string;
	name?: string;
	status: string;
	error?: string | null;
	persistent?: boolean | null;
	toolbox_proxy_url?: string | null;
	/** Whether an accepted start, resume or restart has not reached `running` yet. */
	start_pending?: boolean | null;
	start_timeout_at?: string | null;
	/** Why the last one ended without running the sandbox (`QUEUE_TIMEOUT`). */
	last_error?: string | null;
	/** Increases with every change to the sandbox. */
	version?: number;
	[k: string]: unknown;
}

/** `POST /sandboxes` response. `access_token` is a secret and never leaves the node. */
export interface SandboxCreateOperation extends Sandbox {
	access_token?: string | null;
	access_token_expires_at?: string | null;
	wait_cap_seconds?: number;
}

/** 202 body of start/stop/pause/resume/delete. */
export interface AsyncOperation {
	id: string;
	status: string;
	/** Start and resume: reads of the sandbox with a lower `version` are from before the request. */
	version?: number;
	start_pending?: boolean | null;
	start_timeout_at?: string | null;
}

export interface SandboxSearchPage {
	sandboxes: Sandbox[];
	next_cursor?: string | null;
	total?: number;
}

export interface SandboxPort {
	port: number;
	public: boolean;
	url: string;
	created_at?: string;
}

export interface PreviewUrl {
	url: string;
	token: string;
}

export interface SignedPreviewUrl extends PreviewUrl {
	expires_at: string;
}

export interface Image {
	id: string;
	name?: string | null;
	status: string;
	error?: string | null;
	platform?: boolean;
	anonymous?: boolean;
	created_at?: string;
	[k: string]: unknown;
}

export interface ImageSearchPage {
	images: Image[];
	next_cursor?: string | null;
	total?: number;
}

export interface Volume {
	id: string;
	name: string;
	status: string;
	[k: string]: unknown;
}

export interface VolumeSearchPage {
	volumes: Volume[];
	next_cursor?: string | null;
	total?: number;
}

export type ProcessReason = 'exited' | 'signaled' | 'timed_out' | 'lost' | 'failed' | string;

export interface LogFrame {
	channel: string;
	data: string;
	cursor?: string;
}

export interface ProcessLogsPage {
	frames: LogFrame[];
	nextCursor: string;
	eof: boolean;
	truncatedHead?: boolean;
}

export interface ProcessRecord {
	id: string;
	state: 'starting' | 'provisioning' | 'running' | 'terminal' | string;
	exitCode?: number | null;
	reason?: ProcessReason;
	signal?: string | null;
	logs?: ProcessLogsPage;
	[k: string]: unknown;
}

export interface ExitResult {
	exitCode?: number | null;
	reason?: ProcessReason;
	signal?: string | null;
}

export interface CreateProcessRequest {
	kind: 'exec' | 'code';
	shellCommand?: string;
	code?: string;
	language?: string;
	sessionId?: string;
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
}

export interface InterpreterSession {
	id: string;
	[k: string]: unknown;
}
