import type { ILoadOptionsFunctions, INodePropertyOptions } from 'n8n-workflow';

import { API_ENDPOINTS } from '../helpers/constants';
import { searchPages } from '../helpers/pagination';
import type { Image } from '../helpers/types';

// Safety cap so the picker stays responsive for very large projects.
const MAX_IMAGES = 1000;

/** Ready images of the project and the platform, for the Sandbox Create image picker. */
export async function getImages(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const images = await searchPages<Image>(
		this,
		API_ENDPOINTS.image.search,
		'images',
		{ platform: 'any', status: 'ready', sort: 'name', order: 'asc' },
		MAX_IMAGES,
	);

	const options: INodePropertyOptions[] = [
		{
			name: '(Platform Default)',
			value: '',
			description: 'Boot the platform default image (daytona-base)',
		},
	];
	for (const image of images) {
		const id = image.id?.trim();
		if (!id) continue;
		const name = image.name?.trim();
		const suffix = image.platform ? ' (platform)' : image.anonymous ? ' (anonymous)' : '';
		// Submit the immutable ID; show the name.
		options.push({ name: `${name || id}${suffix}`, value: id });
	}
	return options;
}
