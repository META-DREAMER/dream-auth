import { z } from "zod";

/**
 * Scopes a user grants to an app in the authorization-code flow.
 *
 * These are the only scopes an authorization-code client may hold. Resource
 * scopes are machine-only: a client gets them through
 * `clientCredentialsScopes`, never through a user's sign-in. Better Auth
 * already refuses `openid`, `profile`, `email` and `offline_access` as
 * `client_credentials` scopes; `groups` is ours and equally user-shaped.
 */
export const USER_SCOPES = [
	"openid",
	"profile",
	"email",
	"groups",
	"offline_access",
] as const;

const userScopeSet: ReadonlySet<string> = new Set(USER_SCOPES);

export function isUserScope(scope: string): boolean {
	return userScopeSet.has(scope);
}

/**
 * A protected resource (RFC 8707), from `OIDC_RESOURCES`.
 *
 * `identifier` is the `resource` parameter a machine client sends and becomes
 * the access token's `aud`. `scopes` are the scopes a token for it may carry.
 */
export const oidcResourceSchema = z
	.object({
		identifier: z
			.string()
			.url()
			.refine((value) => !value.includes("#"), {
				message: "a resource identifier must not contain a fragment",
			}),
		name: z.string().min(1).optional(),
		scopes: z
			.array(z.string().min(1).regex(/^\S+$/, "a scope cannot contain spaces"))
			.min(1)
			.refine((scopes) => !scopes.some(isUserScope), {
				message: `resource scopes cannot reuse a user scope (${USER_SCOPES.join(", ")})`,
			}),
	})
	.strict();

export type OidcResource = z.infer<typeof oidcResourceSchema>;

export const oidcResourcesSchema = z
	.array(oidcResourceSchema)
	.superRefine((resources, ctx) => {
		const seen = new Set<string>();
		for (const [index, resource] of resources.entries()) {
			if (seen.has(resource.identifier)) {
				ctx.addIssue({
					code: "custom",
					path: [index, "identifier"],
					message: `duplicate resource identifier: ${resource.identifier}`,
				});
			}
			seen.add(resource.identifier);
		}
	});

/**
 * Parse `OIDC_RESOURCES`. Throws on invalid input: a protected resource is
 * security configuration, so a typo fails startup instead of being skipped.
 */
export function parseOidcResourcesJson(
	value: string | undefined,
): OidcResource[] {
	if (!value) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch (error) {
		throw new Error(`[OIDC] OIDC_RESOURCES is not valid JSON: ${error}`);
	}
	const result = oidcResourcesSchema.safeParse(parsed);
	if (!result.success) {
		throw new Error(
			`[OIDC] Invalid OIDC_RESOURCES: ${z.prettifyError(result.error)}`,
		);
	}
	return result.data;
}

/** Every scope the provider supports: user scopes plus resource scopes. */
export function buildProviderScopes(resources: OidcResource[]): string[] {
	return [
		...new Set([
			...USER_SCOPES,
			...resources.flatMap((resource) => resource.scopes),
		]),
	];
}

/**
 * The `oauthProvider()` options that govern who may hold which scope,
 * shared by `src/lib/auth.ts` and the integration tests.
 *
 * Clients and resources are config-owned: `sync-oidc-clients.ts` writes the
 * `oauthClient`, `oauthResource` and `oauthClientResource` rows. So the
 * plugin's `resources` option is left unset (it would be a second writer),
 * and the HTTP client-management endpoints are closed to every session.
 * Without that, any signed-in user could register a client through
 * `/oauth2/create-client` and ask for a resource scope in their own sign-in.
 *
 * `enforcePerClientResources` stays at its default (`true`): a client gets a
 * token for a resource only when the sync linked it.
 */
export function buildOauthProviderAccessOptions(resources: OidcResource[]): {
	scopes: string[];
	clientPrivileges: () => false;
	resourcePrivileges: () => false;
} {
	return {
		scopes: buildProviderScopes(resources),
		clientPrivileges: () => false,
		resourcePrivileges: () => false,
	};
}
