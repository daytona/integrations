import type { IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { isPathSegment } from './path';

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

/** A required ID or name that goes into a request path. */
export function requireId(
	ctx: IExecuteFunctions,
	value: unknown,
	displayName: string,
	itemIndex: number,
): string {
	const id = requireNonEmpty(ctx, value, displayName, itemIndex);
	if (!isPathSegment(id)) {
		throw new NodeOperationError(
			ctx.getNode(),
			`${displayName} is not valid; got ${JSON.stringify(id)}.`,
			{ itemIndex },
		);
	}
	return id;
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
		!Number.isSafeInteger(number) ||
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
