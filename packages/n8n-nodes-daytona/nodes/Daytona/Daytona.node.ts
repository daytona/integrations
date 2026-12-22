import type { INodeTypeBaseDescription, IVersionedNodeType } from 'n8n-workflow';
import { VersionedNodeType } from 'n8n-workflow';

import { DaytonaV1 } from './DaytonaV1.node';
import { DaytonaV2 } from './DaytonaV2.node';

/**
 * Version 1 is the deprecated Daytona v0 API implementation, kept so saved
 * workflows keep running. Version 2 (the default for new nodes) uses the
 * Daytona v2 API.
 */
export class Daytona extends VersionedNodeType {
	constructor() {
		const baseDescription: INodeTypeBaseDescription = {
			displayName: 'Daytona',
			name: 'daytona',
			icon: { light: 'file:daytona.svg', dark: 'file:daytona.dark.svg' },
			group: ['transform'],
			subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
			description:
				'Manage Daytona sandboxes, images, and volumes; run code and shell commands; drive a full Git pipeline; and manage the sandbox filesystem',
			defaultVersion: 2,
		};

		const nodeVersions: IVersionedNodeType['nodeVersions'] = {
			1: new DaytonaV1(),
			2: new DaytonaV2(),
		};

		super(nodeVersions, baseDescription);
	}
}
