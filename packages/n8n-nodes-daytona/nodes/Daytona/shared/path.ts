/** Whether a value is still exactly one URL path segment once encoded (encoding alone does not ensure it). */
export function isPathSegment(value: string): boolean {
	return value !== '' && value !== '.' && value !== '..';
}

/** Encode a value as one URL path segment. Every dynamic part of a request path goes through here. */
export function pathSegment(value: string | number): string {
	const segment = String(value);
	if (!isPathSegment(segment)) {
		throw new Error(`Invalid value in a request path: ${JSON.stringify(segment)}.`);
	}
	return encodeURIComponent(segment);
}
