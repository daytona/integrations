import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class DaytonaApi implements ICredentialType {
	name = 'daytonaApi';

	displayName = 'Daytona API';

	icon = { light: 'file:daytona.svg', dark: 'file:daytona.dark.svg' } as const;

	documentationUrl =
		'https://github.com/daytona/integrations/tree/main/packages/n8n-nodes-daytona#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'Daytona API key. Create one at <a href="https://app.daytona.io/dashboard/keys" target="_blank">app.daytona.io/dashboard/keys</a>.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.daytona.com',
			placeholder: 'https://api.daytona.com',
			description:
				'Daytona API base URL. Leave the default for Daytona Cloud. The old default <code>https://app.daytona.io/api</code> (Daytona v0) is read as the default. The deprecated node version 1 keeps calling the v0 API at <code>https://app.daytona.io/api</code> unless this points to another v0 server.',
		},
		{
			displayName: 'Organization ID (Node Version 1 Only)',
			name: 'organizationId',
			type: 'string',
			default: '',
			description:
				'Only for the deprecated node version 1 (Daytona v0 API) with a JWT token, sent as the <code>X-Daytona-Organization-ID</code> header. API keys and node version 2 do not use it.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	// `GET /sandboxes/search` exists only on the v2 API, so a v0 base URL fails the
	// test (`/api-keys/current` answers on both and would hide it).
	test: ICredentialTestRequest = {
		request: {
			baseURL:
				'={{ ["", "https://app.daytona.io", "https://app.daytona.io/", "https://app.daytona.io/api", "https://app.daytona.io/api/"].includes(String($credentials.baseUrl || "").trim().toLowerCase()) ? "https://api.daytona.com" : String($credentials.baseUrl).trim() }}',
			url: '/sandboxes/search',
			qs: { limit: 1 },
		},
	};
}
