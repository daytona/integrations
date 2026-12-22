import type { IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

interface KeyValueEntry {
	name?: string;
	value?: string;
}

interface FixedCollectionShape {
	entry?: KeyValueEntry[];
	[k: string]: unknown;
}

export function fixedCollectionToObject(
	collection: FixedCollectionShape | undefined,
	entryKey = 'entry',
): Record<string, string> | undefined {
	const entries = collection?.[entryKey] as KeyValueEntry[] | undefined;
	if (!Array.isArray(entries) || entries.length === 0) return undefined;

	const result: Record<string, string> = {};
	for (const { name, value } of entries) {
		if (typeof name === 'string' && name.trim().length > 0) {
			// defineProperty keeps a key such as `__proto__` as an own property.
			Object.defineProperty(result, name.trim(), {
				value: typeof value === 'string' ? value : '',
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

export function omitUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
	const result: Partial<T> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (value !== undefined && value !== '' && value !== null) {
			result[key as keyof T] = value as T[keyof T];
		}
	}
	return result;
}

/**
 * Trim a required string parameter and throw when it is empty. `required: true`
 * only blocks an empty field in the editor; an expression can still resolve to
 * an empty or non-string value.
 */
export function requireNonEmpty(
	ctx: IExecuteFunctions,
	value: unknown,
	displayName: string,
	itemIndex: number,
): string {
	const trimmed = typeof value === 'string' ? value.trim() : '';
	if (!trimmed) {
		throw new NodeOperationError(ctx.getNode(), `${displayName} is required and cannot be empty.`, {
			itemIndex,
		});
	}
	return trimmed;
}

/**
 * The v2 toolbox refuses relative paths (`400 INVALID_FILE_PATH`). Check them
 * before the request so the error names the field.
 */
export function requireAbsolutePath(
	ctx: IExecuteFunctions,
	value: unknown,
	displayName: string,
	itemIndex: number,
): string {
	const path = requireNonEmpty(ctx, value, displayName, itemIndex);
	if (!path.startsWith('/')) {
		throw new NodeOperationError(
			ctx.getNode(),
			`${displayName} must be an absolute path (for example /root/${path.replace(/^\.?\/*/, '')}); got "${path}".`,
			{
				itemIndex,
				description:
					'Sandboxes run as root by default, so the home directory is /root. Relative paths are rejected by the Daytona v2 API.',
			},
		);
	}
	return path;
}

/** Split a comma- or newline-separated list, dropping blanks. */
export function splitList(value: unknown): string[] {
	if (typeof value !== 'string') return [];
	return value
		.split(/[\n,]/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

/** Parse a list of TCP ports (1-65535). */
export function parsePorts(
	ctx: IExecuteFunctions,
	value: unknown,
	displayName: string,
	itemIndex: number,
): number[] {
	const ports: number[] = [];
	for (const part of splitList(typeof value === 'number' ? String(value) : value)) {
		const port = Number(part);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new NodeOperationError(
				ctx.getNode(),
				`${displayName} must list ports from 1 to 65535; got "${part}".`,
				{ itemIndex },
			);
		}
		if (!ports.includes(port)) ports.push(port);
	}
	return ports;
}

/** A whole number within bounds, or a validation error naming the field. */
export function requireWholeNumber(
	ctx: IExecuteFunctions,
	value: unknown,
	displayName: string,
	itemIndex: number,
	{ min = 1, max, unit = '' }: { min?: number; max?: number; unit?: string } = {},
): number {
	const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	if (
		typeof number !== 'number' ||
		!Number.isInteger(number) ||
		number < min ||
		(max !== undefined && number > max)
	) {
		const range = max === undefined ? `at least ${min}` : `from ${min} to ${max}`;
		throw new NodeOperationError(
			ctx.getNode(),
			`${displayName} must be a whole number${unit ? ` of ${unit}` : ''} ${range}; got ${JSON.stringify(value)}.`,
			{ itemIndex },
		);
	}
	return number;
}

/** A whole number of seconds within bounds (an expression can bypass the editor's bounds). */
export function requireSeconds(
	ctx: IExecuteFunctions,
	value: unknown,
	displayName: string,
	itemIndex: number,
	{ min = 1, max }: { min?: number; max?: number } = {},
): number {
	return requireWholeNumber(ctx, value, displayName, itemIndex, { min, max, unit: 'seconds' });
}

/** A trimmed string parameter, or `fallback` when it is empty or not a string. */
export function stringOr(value: unknown, fallback: string): string {
	return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}
