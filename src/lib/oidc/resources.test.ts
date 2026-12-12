import { describe, expect, it } from "vitest";
import {
	buildOauthProviderAccessOptions,
	buildProviderScopes,
	parseOidcResourcesJson,
	USER_SCOPES,
} from "./resources";

const api = { identifier: "https://api.example.com", scopes: ["api:read"] };

describe("parseOidcResourcesJson", () => {
	it("returns no resources when unset", () => {
		expect(parseOidcResourcesJson(undefined)).toEqual([]);
		expect(parseOidcResourcesJson("")).toEqual([]);
	});

	it("parses a resource list", () => {
		expect(parseOidcResourcesJson(JSON.stringify([api]))).toEqual([api]);
	});

	it.each([
		["invalid JSON", "[", /not valid JSON/],
		["a non-array", JSON.stringify(api), /Invalid OIDC_RESOURCES/],
		[
			"a non-URL identifier",
			JSON.stringify([{ ...api, identifier: "api" }]),
			/Invalid OIDC_RESOURCES/,
		],
		[
			"a fragment in the identifier",
			JSON.stringify([{ ...api, identifier: "https://api.example.com/#x" }]),
			/must not contain a fragment/,
		],
		[
			"no scopes",
			JSON.stringify([{ ...api, scopes: [] }]),
			/Invalid OIDC_RESOURCES/,
		],
		[
			"a user scope",
			JSON.stringify([{ ...api, scopes: ["api:read", "email"] }]),
			/cannot reuse a user scope/,
		],
		[
			"a duplicate identifier",
			JSON.stringify([api, api]),
			/duplicate resource identifier/,
		],
		[
			"an unknown field",
			JSON.stringify([{ ...api, allowedScopes: ["x"] }]),
			/Invalid OIDC_RESOURCES/,
		],
	])("throws on %s", (_name, value, message) => {
		expect(() => parseOidcResourcesJson(value)).toThrow(message);
	});
});

describe("buildOauthProviderAccessOptions", () => {
	it("supports the user scopes plus every resource scope, once", () => {
		expect(
			buildProviderScopes([
				api,
				{ identifier: "https://b.example.com", scopes: ["api:read", "b:x"] },
			]),
		).toEqual([...USER_SCOPES, "api:read", "b:x"]);
	});

	it("closes HTTP client and resource management to every session", () => {
		const options = buildOauthProviderAccessOptions([api]);
		expect(options.clientPrivileges()).toBe(false);
		expect(options.resourcePrivileges()).toBe(false);
	});
});
