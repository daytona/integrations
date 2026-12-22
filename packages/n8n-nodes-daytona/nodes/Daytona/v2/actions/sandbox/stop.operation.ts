import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';

import { executeTransition, transitionDescription } from './transition';

export const description: INodeProperties[] = transitionDescription('stop');

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	return await executeTransition.call(this, 'stop', itemIndex);
}
