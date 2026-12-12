/**
 * End-to-end: a machine client gets an RFC 8707 resource-bound access token
 * with the client_credentials grant, and a resource server verifies it
 * offline with jose against the JWKS. Also covers what must NOT work: user
 * sign-ins reaching resource scopes, users registering their own clients,
 * and tokens for revoked clients, links, scopes or resources.
 *
 * A real Better Auth instance on the Testcontainers Postgres, configured the
 * way src/lib/auth.ts configures it, with rows written by the real sync.
 */

import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { jwt } from "better-auth/plugins";
import {
	createLocalJWKSet,
	decodeProtectedHeader,
	type JSONWebKeySet,
	jwtVerify,
} from "jose";
import { Pool } from "pg";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { hashClientSecret } from "./hash-client-secret";
import { buildJwtPluginOptions } from "./issuer";
import {
	buildOauthProviderAccessOptions,
	type OidcResource,
} from "./resources";
import { type OidcClientConfig, oidcClientSchema } from "./schemas";

vi.mock("@/env", () => ({
	serverEnv: { OIDC_REQUIRE_PKCE: true },
}));

import {
	_resetSeedingState,
	ensureOidcClientsSeeded,
	type OidcSeedAdapter,
} from "./sync-oidc-clients";

const BASE_URL = "http://localhost:3000";
const ISSUER = buildJwtPluginOptions(BASE_URL).jwt?.issuer as string;
const API = "https://api.example.com";
const OTHER = "https://other.example.com";

const resources: OidcResource[] = [
	{ identifier: API, scopes: ["api:read", "api:write"] },
	{ identifier: OTHER, scopes: ["other:read"] },
];

const machine = oidcClientSchema.parse({
	clientId: "svc",
	name: "Service",
	clientSecret: "machine-secret",
	grantTypes: ["client_credentials"],
	clientCredentialsScopes: ["api:read"],
	resources: [API],
});

const signIn = oidcClientSchema.parse({
	clientId: "web-app",
	name: "Web App",
	clientSecret: "web-secret",
	redirectURLs: ["https://app.example.com/callback"],
});

describe("machine clients: client_credentials + resource", () => {
	const skipIfNoDb = !process.env.INTEGRATION_TEST_DB_READY;

	let pool: Pool;
	let adapter: OidcSeedAdapter;
	let auth: ReturnType<typeof createAuth>;

	function createAuth(database: Pool) {
		return betterAuth({
			database,
			baseURL: BASE_URL,
			secret: "integration-test-secret-at-least-32-characters",
			emailAndPassword: { enabled: true },
			disabledPaths: ["/token"],
			plugins: [
				jwt(buildJwtPluginOptions(BASE_URL)),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					accessTokenExpiresIn: 3600,
					storeClientSecret: { hash: hashClientSecret },
					...buildOauthProviderAccessOptions(resources),
				}),
			],
		});
	}

	const sync = async (
		clients: OidcClientConfig[],
		configured: OidcResource[] = resources,
	) => {
		_resetSeedingState();
		await ensureOidcClientsSeeded(clients, configured, {
			adapter,
			requirePKCE: true,
		});
	};

	const call = (path: string, init?: RequestInit) =>
		auth.handler(new Request(`${BASE_URL}/api/auth${path}`, init));

	async function token(
		form: Record<string, string>,
		credentials = "svc:machine-secret",
	) {
		const response = await call("/oauth2/token", {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: `Basic ${btoa(credentials)}`,
			},
			body: new URLSearchParams({ grant_type: "client_credentials", ...form }),
		});
		return {
			status: response.status,
			body: (await response.json()) as Record<string, string>,
		};
	}

	async function verifier() {
		const jwks = (await (await call("/jwks")).json()) as JSONWebKeySet;
		return createLocalJWKSet(jwks);
	}

	const verifyOptions = {
		issuer: ISSUER,
		audience: API,
		algorithms: ["EdDSA"],
		typ: "at+jwt",
		requiredClaims: ["exp", "iat", "sub", "client_id", "scope"],
	};

	beforeAll(async () => {
		if (skipIfNoDb) return;
		pool = new Pool({ connectionString: process.env.DATABASE_URL });
		auth = createAuth(pool);
		await (await getMigrations(auth.options)).runMigrations();
		adapter = (await auth.$context).adapter as unknown as OidcSeedAdapter;
	}, 120_000);

	afterAll(async () => {
		if (skipIfNoDb) return;
		await pool?.end();
	});

	beforeEach(async () => {
		if (skipIfNoDb) return;
		await pool.query('DELETE FROM "oauthClientResource"');
		await pool.query('DELETE FROM "oauthClient"');
		await pool.query('DELETE FROM "oauthResource"');
		vi.spyOn(console, "log").mockImplementation(() => {});
		await sync([machine, signIn]);
	});

	it.skipIf(skipIfNoDb)(
		"issues an EdDSA at+jwt bound to the resource, verifiable offline",
		async () => {
			const { status, body } = await token({
				resource: API,
				scope: "api:read",
			});
			expect(status).toBe(200);
			expect(body.expires_in).toBe(3600);

			const header = decodeProtectedHeader(body.access_token);
			expect(header).toMatchObject({ alg: "EdDSA", typ: "at+jwt" });

			const { payload } = await jwtVerify(
				body.access_token,
				await verifier(),
				verifyOptions,
			);
			expect(payload).toMatchObject({
				iss: ISSUER,
				aud: API,
				sub: "svc",
				client_id: "svc",
				scope: "api:read",
			});
		},
	);

	it.skipIf(skipIfNoDb)(
		"grants the client's whole ceiling when the request names no scope",
		async () => {
			const { body } = await token({ resource: API });
			const { payload } = await jwtVerify(
				body.access_token,
				await verifier(),
				verifyOptions,
			);
			expect(payload.scope).toBe("api:read");
		},
	);

	it.skipIf(skipIfNoDb)(
		"the verifier rejects the wrong audience, issuer, type or a tampered token",
		async () => {
			const { body } = await token({ resource: API, scope: "api:read" });
			const keys = await verifier();
			const at = body.access_token;

			await expect(
				jwtVerify(at, keys, { ...verifyOptions, audience: OTHER }),
			).rejects.toMatchObject({ code: "ERR_JWT_CLAIM_VALIDATION_FAILED" });
			await expect(
				jwtVerify(at, keys, {
					...verifyOptions,
					issuer: "https://other-issuer.example.com",
				}),
			).rejects.toMatchObject({ code: "ERR_JWT_CLAIM_VALIDATION_FAILED" });
			await expect(
				jwtVerify(at, keys, { ...verifyOptions, typ: "JWT" }),
			).rejects.toMatchObject({ code: "ERR_JWT_CLAIM_VALIDATION_FAILED" });
			await expect(
				jwtVerify(at, keys, { ...verifyOptions, algorithms: ["RS256"] }),
			).rejects.toMatchObject({ code: "ERR_JOSE_ALG_NOT_ALLOWED" });

			const [h, p, s] = at.split(".");
			const flipped = `${s[0] === "A" ? "B" : "A"}${s.slice(1)}`;
			await expect(
				jwtVerify(`${h}.${p}.${flipped}`, keys, verifyOptions),
			).rejects.toMatchObject({
				code: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
			});

			const later = new Date(Date.now() + 2 * 3600 * 1000);
			await expect(
				jwtVerify(at, keys, { ...verifyOptions, currentDate: later }),
			).rejects.toMatchObject({ code: "ERR_JWT_EXPIRED" });
		},
	);

	it.skipIf(skipIfNoDb)(
		"without `resource` the token is opaque, so a JWT verifier rejects it",
		async () => {
			const { status, body } = await token({ scope: "api:read" });
			expect(status).toBe(200);
			expect(body.access_token.split(".")).toHaveLength(1);
		},
	);

	it.skipIf(skipIfNoDb)(
		"refuses scopes and resources not granted",
		async () => {
			expect(await token({ resource: API, scope: "api:write" })).toMatchObject({
				status: 400,
				body: { error: "invalid_scope" },
			});
			expect(await token({ resource: API, scope: "openid" })).toMatchObject({
				status: 400,
				body: { error: "invalid_scope" },
			});
			// Configured, but this client is not linked to it.
			expect(await token({ resource: OTHER })).toMatchObject({
				status: 400,
				body: { error: "invalid_target" },
			});
			expect(
				await token({ resource: "https://unknown.example.com" }),
			).toMatchObject({ status: 400, body: { error: "invalid_target" } });
			expect(await token({ resource: API }, "svc:wrong-secret")).toMatchObject({
				status: 401,
				body: { error: "invalid_client" },
			});
			// A sign-in client has no client_credentials ceiling.
			expect(
				await token({ resource: API }, "web-app:web-secret"),
			).toMatchObject({ status: 400 });
		},
	);

	describe("user flows cannot reach resource scopes", () => {
		const authorize = async (scope?: string) => {
			const query = new URLSearchParams({
				response_type: "code",
				client_id: "web-app",
				redirect_uri: "https://app.example.com/callback",
				state: "s",
				code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
				code_challenge_method: "S256",
			});
			if (scope) query.set("scope", scope);
			const response = await call(`/oauth2/authorize?${query}`, {
				redirect: "manual",
			});
			return new URL(response.headers.get("location") ?? "", BASE_URL);
		};

		it.skipIf(skipIfNoDb)(
			"an authorize request for a resource scope is refused",
			async () => {
				const location = await authorize("openid api:read");
				expect(location.origin).toBe("https://app.example.com");
				expect(location.searchParams.get("error")).toBe("invalid_scope");
			},
		);

		it.skipIf(skipIfNoDb)(
			"an authorize request naming no scope gets user scopes only",
			async () => {
				// No session, so the request goes on to the login page carrying
				// the scope set the plugin resolved for it.
				const location = await authorize();
				expect(location.pathname).toBe("/login");
				expect(location.searchParams.get("scope")?.split(" ")).toEqual([
					"openid",
					"profile",
					"email",
					"groups",
					"offline_access",
				]);
			},
		);

		it.skipIf(skipIfNoDb)(
			"a signed-in user cannot register a client of their own",
			async () => {
				const signUp = await auth.api.signUpEmail({
					body: {
						email: `user-${Date.now()}@example.com`,
						password: "a-long-test-password",
						name: "User",
					},
					returnHeaders: true,
				});
				const cookie = signUp.headers.get("set-cookie")?.split(";")[0] ?? "";

				const response = await call("/oauth2/create-client", {
					method: "POST",
					headers: { "content-type": "application/json", cookie },
					body: JSON.stringify({
						client_name: "mine",
						redirect_uris: ["https://evil.example.com/cb"],
						scope: "openid api:read",
					}),
				});
				expect(response.status).toBe(401);
				const { rows } = await pool.query(
					'SELECT count(*)::int AS n FROM "oauthClient"',
				);
				expect(rows[0].n).toBe(2);
			},
		);
	});

	describe("revocation through config", () => {
		it.skipIf(skipIfNoDb)("a client removed from config", async () => {
			await sync([signIn]);
			expect(await token({ resource: API })).toMatchObject({
				body: { error: "invalid_client" },
			});
		});

		it.skipIf(skipIfNoDb)("a client set to disabled", async () => {
			await sync([{ ...machine, disabled: true }, signIn]);
			expect(await token({ resource: API })).toMatchObject({
				body: { error: "invalid_client" },
			});
		});

		it.skipIf(skipIfNoDb)("a scope removed from the client", async () => {
			await sync([
				{
					...machine,
					clientCredentialsScopes: ["api:write"],
				},
				signIn,
			]);
			expect(await token({ resource: API, scope: "api:read" })).toMatchObject({
				body: { error: "invalid_scope" },
			});
		});

		it.skipIf(skipIfNoDb)("a resource unlinked from the client", async () => {
			await sync([
				{
					...machine,
					resources: [OTHER],
					clientCredentialsScopes: ["other:read"],
				},
				signIn,
			]);
			expect(await token({ resource: API })).toMatchObject({
				body: { error: "invalid_target" },
			});
			expect((await token({ resource: OTHER })).status).toBe(200);
		});

		it.skipIf(skipIfNoDb)("a resource removed from config", async () => {
			const otherClient = {
				...machine,
				resources: [OTHER],
				clientCredentialsScopes: ["other:read"],
			};
			await sync([otherClient, signIn], [resources[1]]);
			expect(await token({ resource: API })).toMatchObject({
				body: { error: "invalid_target" },
			});
		});

		it.skipIf(skipIfNoDb)("restoring the config restores access", async () => {
			await sync([signIn], []);
			await sync([machine, signIn]);
			expect((await token({ resource: API })).status).toBe(200);
		});
	});
});
