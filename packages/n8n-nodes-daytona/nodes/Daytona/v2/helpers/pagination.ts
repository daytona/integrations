import type { IDataObject, IExecuteFunctions, ILoadOptionsFunctions } from 'n8n-workflow';

import { daytonaApiRequest } from './transport';

/** The search endpoints cap a page at 200 items. */
export const MAX_PAGE_SIZE = 200;

/**
 * Read a cursor-paginated `GET /…/search` endpoint (`{<itemsKey>: [...],
 * next_cursor}`) until `max` items are collected or the last page.
 */
export async function searchPages<T>(
	ctx: IExecuteFunctions | ILoadOptionsFunctions,
	endpoint: string,
	itemsKey: string,
	qs: IDataObject,
	max: number,
): Promise<T[]> {
	const items: T[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	while (items.length < max) {
		const page = (await daytonaApiRequest.call(ctx, 'GET', endpoint, undefined, {
			qs: {
				...qs,
				limit: Math.min(MAX_PAGE_SIZE, max - items.length),
				...(cursor ? { cursor } : {}),
			},
			retry: true,
		})) as IDataObject;
		const batch = (page?.[itemsKey] as T[] | undefined) ?? [];
		items.push(...batch);
		const next = page?.next_cursor as string | null | undefined;
		// Follow the cursor even past an empty page; stop on the last page and on
		// a cursor already followed (no progress).
		if (!next || seen.has(next)) break;
		seen.add(next);
		cursor = next;
	}
	return items.slice(0, max);
}
