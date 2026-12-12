/**
 * OIDC Client DB Seeding Module
 *
 * Persists the OIDC clients from configuration (`OIDC_CLIENTS`,
 * `OIDC_CLIENTS_FILE`) into the `oauthClient` table, and the protected
 * resources (`OIDC_RESOURCES`) into `oauthResource`, linking each client to
 * the resources it lists in `oauthClientResource`.
 *
 * Configuration is the source of truth, so a sync also revokes: a client or
 * resource that is no longer configured is disabled, and a link the config no
 * longer lists is deleted. Disabling (rather than deleting) keeps the row's
 * history and is undone by putting the entry back in the config.
 *
 * Since Better Auth 1.7 this is the *only* way to register a config-driven
 * client: `@better-auth/oauth-provider` dropped the `trustedClients` option
 * that `oidcProvider` had, so every client - including a trusted one that skips
 * consent - must exist as a database row. `cachedTrustedClients` on the plugin
 * only controls caching of those rows, it does not define them.
 *
 * Rows are written through the Better Auth database adapter rather than raw
 * SQL, so array columns (`redirectUris`, `grantTypes`, ...) and the JSON
 * `metadata` column are serialized exactly the way the plugin reads them back.
 */

import { serverEnv } from "@/env";
import { hashClientSecret } from "./hash-client-secret";
import { type OidcResource, USER_SCOPES } from "./resources";
import type { OidcClientConfig } from "./schemas";

/** The model name of the client table (`oauthApplication` before 1.7). */
export const OAUTH_CLIENT_MODEL = "oauthClient";
export const OAUTH_RESOURCE_MODEL = "oauthResource";
export const OAUTH_CLIENT_RESOURCE_MODEL = "oauthClientResource";

type Where = { field: string; value: unknown };

/**
 * The slice of the Better Auth database adapter this module needs.
 *
 * Declared structurally so tests can supply a real adapter from a test
 * Better Auth instance without depending on the app's own `auth` singleton.
 */
export interface OidcSeedAdapter {
	findOne<T>(data: { model: string; where: Where[] }): Promise<T | null>;
	findMany<T>(data: {
		model: string;
		where?: Where[];
		limit?: number;
		offset?: number;
		sortBy?: { field: string; direction: "asc" | "desc" };
	}): Promise<T[]>;
	create<T extends Record<string, unknown>>(data: {
		model: string;
		data: Record<string, unknown>;
	}): Promise<T>;
	update<T>(data: {
		model: string;
		where: Where[];
		update: Record<string, unknown>;
	}): Promise<T | null>;
	delete(data: { model: string; where: Where[] }): Promise<void>;
}

/**
 * Validation errors for OIDC client configuration
 */
class OidcClientValidationError extends Error {
	constructor(
		public clientId: string,
		public field: string,
		message: string,
	) {
		super(`[OIDC] Client "${clientId}" validation failed: ${message}`);
		this.name = "OidcClientValidationError";
	}
}

/**
 * Validate an OIDC client configuration before it is written to the database.
 *
 * @throws OidcClientValidationError if validation fails
 */
function validateOidcClientForDb(
	client: OidcClientConfig,
	resources: OidcResource[],
): void {
	if (!client.clientId || client.clientId.trim() === "") {
		throw new OidcClientValidationError(
			client.clientId || "(empty)",
			"clientId",
			"clientId cannot be empty",
		);
	}

	if (!client.name || client.name.trim() === "") {
		throw new OidcClientValidationError(
			client.clientId,
			"name",
			"name cannot be empty",
		);
	}

	const authorizationCode = client.grantTypes.includes("authorization_code");

	if (authorizationCode && !client.redirectURLs?.length) {
		throw new OidcClientValidationError(
			client.clientId,
			"redirectURLs",
			"At least one redirect URL is required for authorization_code flow",
		);
	}

	for (const url of client.redirectURLs ?? []) {
		try {
			new URL(url);
		} catch {
			throw new OidcClientValidationError(
				client.clientId,
				"redirectURLs",
				`Invalid redirect URL: ${url}`,
			);
		}
	}

	if (client.tokenEndpointAuthMethod !== "none" && !client.clientSecret) {
		throw new OidcClientValidationError(
			client.clientId,
			"clientSecret",
			`clientSecret is required for tokenEndpointAuthMethod "${client.tokenEndpointAuthMethod}"`,
		);
	}

	if (!client.grantTypes || client.grantTypes.length === 0) {
		throw new OidcClientValidationError(
			client.clientId,
			"grantTypes",
			"At least one grant type is required",
		);
	}

	if (authorizationCode && !client.responseTypes?.length) {
		throw new OidcClientValidationError(
			client.clientId,
			"responseTypes",
			"At least one response type is required for authorization_code flow",
		);
	}

	// A client can only be linked to a configured resource, and may only hold
	// client_credentials scopes that one of its resources accepts.
	const allowed = new Set<string>();
	for (const identifier of client.resources) {
		const resource = resources.find((r) => r.identifier === identifier);
		if (!resource) {
			throw new OidcClientValidationError(
				client.clientId,
				"resources",
				`resource ${identifier} is not in OIDC_RESOURCES`,
			);
		}
		for (const scope of resource.scopes) allowed.add(scope);
	}
	const unscoped = client.clientCredentialsScopes.filter(
		(scope) => !allowed.has(scope),
	);
	if (unscoped.length > 0) {
		throw new OidcClientValidationError(
			client.clientId,
			"clientCredentialsScopes",
			`not a scope of the client's resources: ${unscoped.join(", ")}`,
		);
	}
}

/**
 * Build the `oauthClient` row for a configured client.
 *
 * `clientSecret` is hashed with {@link hashClientSecret}, which is also what
 * the plugin is configured to use, so the stored value verifies against the
 * secret the downstream app presents.
 */
export function toOauthClientRow(
	client: OidcClientConfig,
	options: { requirePKCE: boolean },
): Record<string, unknown> {
	const now = new Date();
	const authorizationCode = client.grantTypes.includes("authorization_code");

	return {
		clientId: client.clientId,
		clientSecret: client.clientSecret
			? hashClientSecret(client.clientSecret)
			: null,
		name: client.name,
		icon: client.icon ?? null,
		redirectUris: client.redirectURLs ?? [],
		grantTypes: client.grantTypes,
		responseTypes: client.responseTypes,
		applicationType: client.applicationType,
		tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
		skipConsent: client.skipConsent,
		disabled: client.disabled,
		// `requirePKCE` defaults to true inside the plugin, so OIDC_REQUIRE_PKCE
		// has to be written onto every row to be able to turn it off.
		requirePKCE: client.requirePKCE ?? options.requirePKCE,
		// A real JSON column since 1.7 - pass the object, not a JSON string.
		metadata: client.metadata ?? null,
		// Never `null`: the plugin reads that as "every scope the provider
		// supports", which includes resource scopes, and grants all of them to
		// an authorize request that names no scope. A user sign-in can only
		// ever reach user scopes; a machine-only client gets none.
		scopes: client.scopes ?? (authorizationCode ? [...USER_SCOPES] : []),
		clientCredentialsScopes: client.clientCredentialsScopes,
		userId: client.userId ?? null,
		createdAt: now,
		updatedAt: now,
	};
}

/** Columns that are only meaningful when the row is first inserted. */
const INSERT_ONLY_FIELDS = ["createdAt"] as const;

function toUpdatePayload(
	row: Record<string, unknown>,
): Record<string, unknown> {
	const update = { ...row };
	for (const field of INSERT_ONLY_FIELDS) {
		delete update[field];
	}
	return update;
}

function isUniqueViolation(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code;
	if (code === "23505") return true;
	const message = error instanceof Error ? error.message : String(error);
	return /duplicate key|unique constraint/i.test(message);
}

/**
 * Insert or update one row by its unique key.
 *
 * Two pods can race on first boot, so a unique-key violation on insert falls
 * back to an update rather than failing startup.
 */
async function upsertRow(
	adapter: OidcSeedAdapter,
	model: string,
	where: Where[],
	row: Record<string, unknown>,
): Promise<void> {
	const existing = await adapter.findOne<{ id: string }>({ model, where });

	if (existing) {
		await adapter.update({ model, where, update: toUpdatePayload(row) });
		return;
	}

	try {
		await adapter.create({ model, data: row });
	} catch (error) {
		if (!isUniqueViolation(error)) throw error;
		await adapter.update({ model, where, update: toUpdatePayload(row) });
	}
}

/**
 * Build the `oauthResource` row for a configured resource.
 *
 * Mirrors the plugin's own resource seeding in `"overwrite"` mode: every
 * policy column the config does not set is reset, so the row is exactly what
 * the config says. The sync writes these rows itself (the plugin's
 * `resources` option is unset) so they exist before the client links that
 * reference them, including on a fresh database.
 */
export function toOauthResourceRow(
	resource: OidcResource,
): Record<string, unknown> {
	const now = new Date();
	return {
		identifier: resource.identifier,
		name: resource.name ?? resource.identifier,
		allowedScopes: resource.scopes,
		accessTokenTtl: null,
		refreshTokenTtl: null,
		signingAlgorithm: null,
		signingKeyId: null,
		customClaims: null,
		dpopBoundAccessTokensRequired: false,
		disabled: false,
		metadata: null,
		createdAt: now,
		updatedAt: now,
	};
}

/** Rows per `findMany` page when reading a whole table. */
const FIND_ALL_PAGE_SIZE = 100;

/**
 * Read every row of `model` matching `where`.
 *
 * The adapter's `findMany` returns at most `defaultFindManyLimit` rows (100
 * unless configured) when no limit is passed, so a single call silently
 * truncates. Revocation decides what to disable or delete from what it does
 * *not* see, so it has to see every row: this pages in a stable order (the
 * unique `id`) until a short page, and throws rather than return a partial
 * result. Nothing is mutated until the read is complete.
 */
async function findAll<T extends { id: string }>(
	adapter: OidcSeedAdapter,
	model: string,
	where?: Where[],
): Promise<T[]> {
	const rows: T[] = [];
	for (;;) {
		const batch = await adapter.findMany<T>({
			model,
			where,
			limit: FIND_ALL_PAGE_SIZE,
			offset: rows.length,
			sortBy: { field: "id", direction: "asc" },
		});
		if (rows.length && batch.length && rows.at(-1)?.id === batch.at(-1)?.id) {
			throw new Error(`[OIDC] Repeated page while reading ${model}`);
		}
		rows.push(...batch);
		if (batch.length < FIND_ALL_PAGE_SIZE) return rows;
	}
}

/** Disable every row of `model` whose `keyField` is not in `keep`. */
async function disableUnconfigured(
	adapter: OidcSeedAdapter,
	model: string,
	keyField: string,
	keep: ReadonlySet<string>,
): Promise<string[]> {
	const rows = await findAll<Record<string, unknown> & { id: string }>(
		adapter,
		model,
	);
	const stale = rows
		.filter((row) => !row.disabled && !keep.has(String(row[keyField])))
		.map((row) => String(row[keyField]));
	for (const key of stale) {
		await adapter.update({
			model,
			where: [{ field: keyField, value: key }],
			update: { disabled: true, updatedAt: new Date() },
		});
	}
	return stale;
}

function logDisabled(kind: string, keys: string[]): void {
	if (keys.length === 0) return;
	console.log(
		`[OIDC] Disabled ${keys.length} ${kind}(s) no longer in config: ${keys.join(", ")}`,
	);
}

/**
 * Make a client's `oauthClientResource` links exactly its `resources`:
 * create the missing ones, delete the ones the config dropped.
 */
async function syncClientResourceLinks(
	adapter: OidcSeedAdapter,
	client: OidcClientConfig,
): Promise<void> {
	const links = await findAll<{ id: string; resourceId: string }>(
		adapter,
		OAUTH_CLIENT_RESOURCE_MODEL,
		[{ field: "clientId", value: client.clientId }],
	);
	const linked = new Set(links.map((link) => link.resourceId));
	const wanted = new Set(client.resources);

	for (const resourceId of wanted) {
		if (linked.has(resourceId)) continue;
		try {
			await adapter.create({
				model: OAUTH_CLIENT_RESOURCE_MODEL,
				data: {
					clientId: client.clientId,
					resourceId,
					createdAt: new Date(),
				},
			});
		} catch (error) {
			// Another pod linked the same pair first.
			if (!isUniqueViolation(error)) throw error;
		}
	}

	for (const resourceId of linked) {
		if (wanted.has(resourceId)) continue;
		await adapter.delete({
			model: OAUTH_CLIENT_RESOURCE_MODEL,
			where: [
				{ field: "clientId", value: client.clientId },
				{ field: "resourceId", value: resourceId },
			],
		});
	}
}

/**
 * Singleton promise to ensure seeding only runs once per process.
 * This handles concurrent startup scenarios (multiple pods, hot reload).
 */
let seedingPromise: Promise<void> | null = null;

/**
 * Resolve the app's Better Auth database adapter.
 *
 * Imported lazily so this module can be unit-tested with a fake adapter
 * without constructing the whole auth instance.
 */
async function getAppAdapter(): Promise<OidcSeedAdapter> {
	const { auth } = await import("@/lib/auth");
	const context = await auth.$context;
	return context.adapter as unknown as OidcSeedAdapter;
}

/**
 * Sync the configured OIDC clients and resources into the database.
 * Idempotent and safe to call multiple times.
 *
 * Runs even with no clients configured, so that removing the last client
 * still revokes it.
 *
 * Must run after the Better Auth migrations have created the tables.
 *
 * @param clients - OIDC client configurations (`OIDC_CLIENTS*`)
 * @param resources - Protected resources (`OIDC_RESOURCES`)
 * @param overrides - Test seam for the adapter and the PKCE default
 */
export async function ensureOidcClientsSeeded(
	clients: OidcClientConfig[],
	resources: OidcResource[] = [],
	overrides?: { adapter?: OidcSeedAdapter; requirePKCE?: boolean },
): Promise<void> {
	// Return existing promise if seeding is already in progress or complete
	if (seedingPromise) {
		return seedingPromise;
	}

	seedingPromise = performSeeding(clients, resources, overrides).catch(
		(error) => {
			// Clear cache on failure so retries can attempt seeding again
			// This handles the case where seeding fails before migrations run
			seedingPromise = null;
			throw error;
		},
	);
	return seedingPromise;
}

/**
 * Internal function to perform the actual seeding operation.
 */
async function performSeeding(
	clients: OidcClientConfig[],
	resources: OidcResource[],
	overrides?: { adapter?: OidcSeedAdapter; requirePKCE?: boolean },
): Promise<void> {
	// Log client IDs but NEVER log secrets
	console.log(
		`[OIDC] Seeding ${clients.length} client(s) to database: ${clients.map((c) => c.clientId).join(", ")}`,
	);

	// Validate all clients before attempting DB operations
	const validationErrors: OidcClientValidationError[] = [];
	for (const client of clients) {
		try {
			validateOidcClientForDb(client, resources);
		} catch (e) {
			if (e instanceof OidcClientValidationError) {
				validationErrors.push(e);
			} else {
				throw e;
			}
		}
	}

	if (validationErrors.length > 0) {
		const errorMessages = validationErrors.map((e) => e.message).join("; ");
		throw new Error(`[OIDC] Client validation failed: ${errorMessages}`);
	}

	// Check for duplicate clientIds
	const clientIds = clients.map((c) => c.clientId);
	const duplicates = clientIds.filter(
		(id, index) => clientIds.indexOf(id) !== index,
	);
	if (duplicates.length > 0) {
		throw new Error(
			`[OIDC] Duplicate clientIds in configuration: ${[...new Set(duplicates)].join(", ")}`,
		);
	}

	const adapter = overrides?.adapter ?? (await getAppAdapter());
	const requirePKCE = overrides?.requirePKCE ?? serverEnv.OIDC_REQUIRE_PKCE;

	try {
		// Resources first: links reference them.
		for (const resource of resources) {
			await upsertRow(
				adapter,
				OAUTH_RESOURCE_MODEL,
				[{ field: "identifier", value: resource.identifier }],
				toOauthResourceRow(resource),
			);
		}
		for (const client of clients) {
			await upsertRow(
				adapter,
				OAUTH_CLIENT_MODEL,
				[{ field: "clientId", value: client.clientId }],
				toOauthClientRow(client, { requirePKCE }),
			);
			await syncClientResourceLinks(adapter, client);
		}

		const revokedClients = await disableUnconfigured(
			adapter,
			OAUTH_CLIENT_MODEL,
			"clientId",
			new Set(clientIds),
		);
		const revokedResources = await disableUnconfigured(
			adapter,
			OAUTH_RESOURCE_MODEL,
			"identifier",
			new Set(resources.map((r) => r.identifier)),
		);
		logDisabled("client", revokedClients);
		logDisabled("resource", revokedResources);
	} catch (error) {
		console.error("[OIDC] Failed to seed clients to database:", error);
		throw error;
	}

	console.log(
		`[OIDC] Successfully seeded ${clients.length} client(s) and ${resources.length} resource(s) to database`,
	);
}

/**
 * Reset the seeding state. Only for testing purposes.
 * @internal
 */
export function _resetSeedingState(): void {
	seedingPromise = null;
}
