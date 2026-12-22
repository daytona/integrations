import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { PROCESS_WAIT_CHUNK_MS, TOOLBOX_ENDPOINTS } from './constants';
import {
	daytonaToolboxRequest,
	getHttpStatus,
	holdTimeout,
	isTransientError,
	toNodeApiError,
} from './transport';
import type {
	CreateProcessRequest,
	ExitResult,
	LogFrame,
	ProcessLogsPage,
	ProcessRecord,
} from './types';

/** How long a code run may take to stop after an interrupt before it is killed. */
const INTERRUPT_GRACE_MS = 15_000;
/** Upper bound on log pages read for one process (each page is clamped by the API). */
const MAX_LOG_PAGES = 10_000;

export interface ProcessOutcome {
	processId: string;
	exit: ExitResult;
	frames: LogFrame[];
	/** The caller's budget ran out before the process ended; it was interrupted or killed. */
	clientTimedOut: boolean;
	/** Retention dropped the head of the log. */
	truncated: boolean;
}

function exitOf(record: ProcessRecord | ExitResult): ExitResult {
	return {
		exitCode: typeof record.exitCode === 'number' ? record.exitCode : null,
		reason: record.reason,
		signal: record.signal ?? null,
	};
}

async function readLogs(
	ctx: IExecuteFunctions,
	sandboxId: string,
	processId: string,
	cursor: string | undefined,
	frames: LogFrame[],
	{ stopWhenEmpty }: { stopWhenEmpty: boolean },
): Promise<{ truncated: boolean }> {
	let truncated = false;
	let next = cursor;
	for (let page = 0; ; page++) {
		if (page >= MAX_LOG_PAGES) {
			// Safety cap reached: report the output as incomplete.
			truncated = true;
			break;
		}
		const qs: IDataObject = { encoding: 'text' };
		if (next) qs.cursor = next;
		const logs = (await daytonaToolboxRequest.call(
			ctx,
			sandboxId,
			'GET',
			TOOLBOX_ENDPOINTS.processLogs(processId),
			undefined,
			{ qs, retry: true },
		)) as ProcessLogsPage;
		frames.push(...(logs.frames ?? []));
		truncated = truncated || logs.truncatedHead === true;
		if (logs.eof) break;
		if (stopWhenEmpty && (logs.frames ?? []).length === 0) break;
		if (!logs.nextCursor || logs.nextCursor === next) break;
		next = logs.nextCursor;
	}
	return { truncated };
}

/**
 * Start a process in the sandbox toolbox (`POST /processes`) and follow it to
 * the end: the create call holds up to one chunk, then `GET /processes/{id}/wait`
 * long-polls in chunks until the process ends or `budgetMs` runs out, and the
 * log is read page by page from the cursor the create call returned.
 *
 * When the budget runs out first, a code run is interrupted (`SIGINT`, like
 * ^C) and a command is killed; `clientTimedOut` is then true.
 */
export async function runProcess(
	ctx: IExecuteFunctions,
	sandboxId: string,
	request: CreateProcessRequest,
	budgetMs: number,
): Promise<ProcessOutcome> {
	const deadline = Date.now() + budgetMs;
	const firstHold = Math.max(1, Math.min(budgetMs, PROCESS_WAIT_CHUNK_MS));

	const created = (await daytonaToolboxRequest.call(
		ctx,
		sandboxId,
		'POST',
		TOOLBOX_ENDPOINTS.processes,
		request as unknown as IDataObject,
		{ qs: { waitMs: firstHold, logs: 'text' }, timeoutMs: holdTimeout(firstHold) },
	)) as ProcessRecord;

	const processId = created.id;
	const frames: LogFrame[] = [...(created.logs?.frames ?? [])];
	let truncated = created.logs?.truncatedHead === true;
	const logsDone = created.logs?.eof === true;
	const cursor = created.logs?.nextCursor;

	let exit: ExitResult | undefined = created.state === 'terminal' ? exitOf(created) : undefined;
	let clientTimedOut = false;

	// Follow the process; if following fails, do not leave it running in the
	// sandbox after the node reports the error.
	try {
		while (!exit) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			const hold = Math.max(1, Math.min(remaining, PROCESS_WAIT_CHUNK_MS));
			let waited: ExitResult;
			try {
				waited = (await daytonaToolboxRequest.call(
					ctx,
					sandboxId,
					'GET',
					TOOLBOX_ENDPOINTS.processWait(processId),
					undefined,
					{ qs: { timeoutMs: hold }, retry: true, deadline, timeoutMs: holdTimeout(hold) },
				)) as ExitResult;
			} catch (error) {
				// Retries stop at the deadline; a transient failure then ends the wait.
				if (isTransientError(error) && Date.now() >= deadline - 1000) break;
				throw toNodeApiError(ctx, error);
			}
			if (waited.reason !== 'timed_out' || typeof waited.exitCode === 'number') {
				exit = exitOf(waited);
				break;
			}
			// `timed_out` is both "the wait expired" and "the process hit its own
			// deadline": the record tells them apart.
			const record = (await daytonaToolboxRequest.call(
				ctx,
				sandboxId,
				'GET',
				TOOLBOX_ENDPOINTS.process(processId),
				undefined,
				{ retry: true },
			)) as ProcessRecord;
			if (record.state === 'terminal') exit = exitOf(record);
		}

		if (!exit) {
			clientTimedOut = true;
			if (request.kind === 'code') {
				exit = await interruptCodeRun(ctx, sandboxId, processId);
			}
			if (!exit) {
				const read = await readLogs(ctx, sandboxId, processId, cursor, frames, {
					stopWhenEmpty: true,
				});
				await killProcess(ctx, sandboxId, processId);
				return {
					processId,
					exit: { exitCode: null, reason: 'timed_out', signal: null },
					frames,
					clientTimedOut,
					truncated: truncated || read.truncated,
				};
			}
		}
	} catch (error) {
		await abandonProcess(ctx, sandboxId, processId, request.kind);
		throw toNodeApiError(ctx, error);
	}

	if (!logsDone) {
		const read = await readLogs(ctx, sandboxId, processId, cursor, frames, {
			stopWhenEmpty: false,
		});
		truncated = truncated || read.truncated;
	}

	return { processId, exit, frames, clientTimedOut, truncated };
}

async function interruptCodeRun(
	ctx: IExecuteFunctions,
	sandboxId: string,
	processId: string,
): Promise<ExitResult | undefined> {
	try {
		await daytonaToolboxRequest.call(
			ctx,
			sandboxId,
			'POST',
			TOOLBOX_ENDPOINTS.processSignals(processId),
			{ signal: 'SIGINT' },
		);
	} catch (error) {
		// 409 PROCESS_TERMINAL: it ended meanwhile; the wait below reads the result.
		if (getHttpStatus(error) !== 409) throw toNodeApiError(ctx, error);
	}
	const waited = (await daytonaToolboxRequest.call(
		ctx,
		sandboxId,
		'GET',
		TOOLBOX_ENDPOINTS.processWait(processId),
		undefined,
		{
			qs: { timeoutMs: INTERRUPT_GRACE_MS },
			retry: true,
			timeoutMs: holdTimeout(INTERRUPT_GRACE_MS),
		},
	)) as ExitResult;
	if (waited.reason === 'timed_out' && typeof waited.exitCode !== 'number') return undefined;
	return exitOf(waited);
}

/** Best effort: interrupt a code run, then delete (kill) the process. Errors are ignored. */
async function abandonProcess(
	ctx: IExecuteFunctions,
	sandboxId: string,
	processId: string,
	kind: CreateProcessRequest['kind'],
): Promise<void> {
	if (kind === 'code') {
		try {
			await daytonaToolboxRequest.call(
				ctx,
				sandboxId,
				'POST',
				TOOLBOX_ENDPOINTS.processSignals(processId),
				{ signal: 'SIGINT' },
			);
		} catch {
			// The delete below stops it either way.
		}
	}
	try {
		await daytonaToolboxRequest.call(
			ctx,
			sandboxId,
			'DELETE',
			TOOLBOX_ENDPOINTS.process(processId),
		);
	} catch {
		// Gone already, or the sandbox is unreachable: nothing more to do.
	}
}

async function killProcess(
	ctx: IExecuteFunctions,
	sandboxId: string,
	processId: string,
): Promise<void> {
	try {
		await daytonaToolboxRequest.call(
			ctx,
			sandboxId,
			'DELETE',
			TOOLBOX_ENDPOINTS.process(processId),
		);
	} catch (error) {
		if (getHttpStatus(error) !== 404) throw toNodeApiError(ctx, error);
	}
}

export interface CommandOutput {
	/** stdout and stderr interleaved in the order they were written (v0's `result`). */
	result: string;
	stdout: string;
	stderr: string;
}

export function collectOutput(frames: LogFrame[]): CommandOutput {
	let result = '';
	let stdout = '';
	let stderr = '';
	for (const frame of frames) {
		if (frame.channel === 'stdout') {
			stdout += frame.data;
			result += frame.data;
		} else if (frame.channel === 'stderr') {
			stderr += frame.data;
			result += frame.data;
		}
	}
	return { result, stdout, stderr };
}

export interface CodeOutput extends CommandOutput {
	/** Rich results: `execute_result` (the last expression) and `display` (e.g. charts), as MIME bundles. */
	outputs: Array<{ type: string; data: IDataObject }>;
	error: { name: string; value: string; traceback: string[] } | null;
	/** Kernel preparation messages (`setup` channel). */
	setup: string;
}

const RICH_CHANNELS = new Set(['execute_result', 'display', 'error']);

function mimeBundle(payload: IDataObject): IDataObject | undefined {
	if ('data' in payload) {
		const data = payload.data;
		if (data && typeof data === 'object' && !Array.isArray(data)) return data as IDataObject;
		if (typeof payload.mime === 'string') return { [payload.mime]: data } as IDataObject;
		return undefined;
	}
	return payload;
}

/**
 * Split a code run's log into text and rich results. The sandbox writes each
 * `execute_result`, `display` and `error` payload as one JSON object and splits
 * a large one across consecutive frames of its channel, so frames are joined
 * until the JSON parses.
 */
export function parseCodeFrames(frames: LogFrame[]): CodeOutput {
	const { result, stdout, stderr } = collectOutput(frames);
	let setup = '';
	const outputs: CodeOutput['outputs'] = [];
	let error: CodeOutput['error'] = null;
	const pending = new Map<string, string>();

	const emit = (channel: string, payload: string): boolean => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			return false;
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
		const record = parsed as IDataObject;
		if (channel === 'error') {
			error = {
				name: String(record.ename ?? ''),
				value: String(record.evalue ?? ''),
				traceback: Array.isArray(record.traceback) ? record.traceback.map(String) : [],
			};
		} else {
			const data = mimeBundle(record);
			if (data) outputs.push({ type: channel, data });
		}
		return true;
	};

	for (const frame of frames) {
		if (frame.channel === 'setup') {
			setup += frame.data;
			continue;
		}
		if (!RICH_CHANNELS.has(frame.channel)) continue;
		const buffered = (pending.get(frame.channel) ?? '') + frame.data;
		if (emit(frame.channel, buffered)) pending.delete(frame.channel);
		else pending.set(frame.channel, buffered);
	}

	return { result, stdout, stderr, outputs, error, setup };
}
