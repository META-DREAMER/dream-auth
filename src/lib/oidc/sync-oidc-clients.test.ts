/**
 * Revocation must see every row, not just the adapter's first page.
 *
 * Better Auth's adapter caps `findMany` at `defaultFindManyLimit` (100) when
 * no limit is passed. These tests run the sync against a real Better Auth
 * adapter (the in-memory one, so no database is needed) holding more rows
 * than that, and check nothing past the first page survives revocation.
 */

import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashClientSecret } from "./hash-client-secret";
import type { OidcResource } from "./resources";
import { type OidcClientConfig, oidcClientSchema } from "./schemas";

vi.mock("@/env", () => ({ serverEnv: { OIDC_REQUIRE_PKCE: true } }));

import {
	_resetSeedingState,
	ensureOidcClientsSeeded,
	toOauthClientRow,
	toOauthResourceRow,
} from "./sync-oidc-clients";

/** Spans more than two pages, past the adapter's default limit of 100. */
const ROWS = 201;

/** Zero-padded so the `id` sort order is the insertion order. */
const rowId = (prefix: string, i: number) =>
	`${prefix}-${String(i).padStart(4, "0")}`;

const api: OidcResource = {
	identifier: "https://api.example.com",
	scopes: ["api:read"],
};

const service: OidcClientConfig = oidcClientSchema.parse({
	clientId: "svc",
	name: "Service",
	clientSecret: "machine-secret",
	grantTypes: ["client_credentials"],
	clientCredentialsScopes: ["api:read"],
	resources: [api.identifier],
});

type Row = Record<string, unknown>;

describe("ensureOidcClientsSeeded beyond one findMany page", () => {
	let db: {
		oauthClient: Row[];
		oauthResource: Row[];
		oauthClientResource: Row[];
	};

	const seed = async (
		clients: OidcClientConfig[],
		resources: OidcResource[],
	) => {
		const auth = betterAuth({
			database: memoryAdapter(db),
			baseURL: "http://localhost:3000",
			secret: "unit-test-secret-at-least-32-characters",
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					storeClientSecret: { hash: hashClientSecret },
				}),
			],
		});
		const { adapter } = await auth.$context;
		_resetSeedingState();
		await ensureOidcClientsSeeded(clients, resources, {
			adapter,
			requirePKCE: true,
		});
	};

	beforeEach(() => {
		db = { oauthClient: [], oauthResource: [], oauthClientResource: [] };
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	it("disables every unconfigured client", async () => {
		for (let i = 0; i < ROWS; i++) {
			db.oauthClient.push({
				...toOauthClientRow(
					{ ...service, clientId: rowId("old", i) },
					{ requirePKCE: true },
				),
				id: rowId("c", i),
			});
		}

		await seed([], []);

		expect(db.oauthClient).toHaveLength(ROWS);
		expect(db.oauthClient.filter((row) => !row.disabled)).toEqual([]);
	});

	it("disables every unconfigured resource", async () => {
		for (let i = 0; i < ROWS; i++) {
			db.oauthResource.push({
				...toOauthResourceRow({
					identifier: `https://old-${i}.example.com`,
					scopes: ["old:read"],
				}),
				id: rowId("r", i),
			});
		}

		await seed([], []);

		expect(db.oauthResource).toHaveLength(ROWS);
		expect(db.oauthResource.filter((row) => !row.disabled)).toEqual([]);
	});

	it("deletes every stale link and keeps the wanted one unduplicated", async () => {
		// The wanted link sorts last, so it is only seen past the first page.
		for (let i = 0; i < ROWS; i++) {
			db.oauthClientResource.push({
				id: rowId("l", i),
				clientId: service.clientId,
				resourceId:
					i === ROWS - 1 ? api.identifier : `https://old-${i}.example.com`,
				createdAt: new Date(),
			});
		}

		await seed([service], [api]);

		expect(
			db.oauthClientResource.map(({ clientId, resourceId }) => ({
				clientId,
				resourceId,
			})),
		).toEqual([{ clientId: service.clientId, resourceId: api.identifier }]);
	});
});
