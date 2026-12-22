/* eslint-disable @n8n/community-nodes/no-restricted-globals */
export interface DaytonaTestCredentials {
	apiKey: string;
	baseUrl: string;
	organizationId?: string;
}

function apiKey(): string | undefined {
	return process.env.DAYTONA_API_KEY?.trim() || undefined;
}

/**
 * Credentials for the node version 2 suites (Daytona v2 API). `DAYTONA_V2_API_URL`
 * overrides the base URL, as in the Daytona SDKs.
 */
export function getV2TestCredentials(): DaytonaTestCredentials | null {
	const key = apiKey();
	if (!key) return null;
	return {
		apiKey: key,
		baseUrl: process.env.DAYTONA_V2_API_URL?.trim() || 'https://api.daytona.com',
	};
}

export function shouldRunV2Integration(): boolean {
	return getV2TestCredentials() !== null;
}

/**
 * Credentials for the deprecated node version 1 suites (Daytona v0 API). They are
 * opt-in with `DAYTONA_TEST_INCLUDE_V1=1`, since they need an organization that
 * can still create v0 sandboxes.
 */
export function getV1TestCredentials(): DaytonaTestCredentials | null {
	const key = apiKey();
	if (!key) return null;
	return {
		apiKey: key,
		baseUrl: process.env.DAYTONA_API_URL?.trim() || 'https://app.daytona.io/api',
		organizationId: process.env.DAYTONA_ORGANIZATION_ID?.trim() ?? '',
	};
}

export function shouldRunV1Integration(): boolean {
	return getV1TestCredentials() !== null && process.env.DAYTONA_TEST_INCLUDE_V1 === '1';
}

export function shouldRunV1Ephemeral(): boolean {
	return shouldRunV1Integration() && process.env.DAYTONA_TEST_INCLUDE_EPHEMERAL === '1';
}

export function shouldRunV1CreateMatrix(): boolean {
	return shouldRunV1Integration() && process.env.DAYTONA_TEST_INCLUDE_CREATE_MATRIX === '1';
}

export const TEST_MATRIX_DEFAULTS = {
	image: process.env.DAYTONA_TEST_IMAGE?.trim() || 'python:3.11',
};

export const TEST_DEFAULTS = {
	snapshot: process.env.DAYTONA_TEST_SNAPSHOT?.trim() || undefined,
	gitRepoUrl: process.env.DAYTONA_TEST_GIT_REPO || 'https://github.com/octocat/Hello-World.git',
};
