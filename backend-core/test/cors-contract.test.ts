import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createMizanBackendApp } from "../src/http/app.js";
import { createMizanNodeHttpServer } from "../src/http/node-server.js";
import type { MembershipStore, TokenVerifier } from "../src/security/trusted-context.js";

const REQUIRED_ALLOW_HEADERS = [
  "Authorization",
  "Content-Type",
  "Idempotency-Key",
  "X-Request-Hash",
  "X-Request-Id",
  "X-Correlation-Id",
  "X-Mizan-Client-Platform",
  "X-Mizan-Ledger-Mode",
] as const;

const REQUIRED_ALLOW_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

function createDummyDeps(allowedOrigins?: readonly string[]) {
  const tokenVerifier: TokenVerifier = {
    async verifyBearerToken() {
      throw new Error("NOT_USED_IN_CORS_PREFLIGHT");
    },
  };
  const membershipStore: MembershipStore = {
    async resolveActivePrincipal() {
      return null;
    },
    async resolveLiveMembership() {
      return null;
    },
  };
  return { tokenVerifier, membershipStore, ...(allowedOrigins ? { allowedOrigins } : {}) };
}

function parseCsvHeader(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

describe("Web-to-Backend CORS Contract — Preflight & Strict Origin Security", () => {
  it("allows OPTIONS preflight with all MizanWebApiClient headers on /api/v1/entities/:aeId/context and O2C routes over real node:http", async () => {
    const allowedOrigin = "http://127.0.0.1:4173";
    const aeId = randomUUID();
    const app = createMizanBackendApp(createDummyDeps([allowedOrigin]));
    const server = createMizanNodeHttpServer({ app, maxBodyBytes: 1024 * 1024 });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const requestedHeaders = REQUIRED_ALLOW_HEADERS.join(", ");

      // 1. Real preflight for GET /context (first request issued by Web UI)
      const contextPreflight = await fetch(`${baseUrl}/api/v1/entities/${aeId}/context`, {
        method: "OPTIONS",
        headers: {
          Origin: allowedOrigin,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": requestedHeaders,
        },
      });
      assert.equal(contextPreflight.status, 204);
      assert.equal(contextPreflight.headers.get("access-control-allow-origin"), allowedOrigin);
      assert.notEqual(contextPreflight.headers.get("access-control-allow-origin"), "*");

      const allowedMethods = parseCsvHeader(contextPreflight.headers.get("access-control-allow-methods"));
      for (const method of REQUIRED_ALLOW_METHODS) {
        assert.ok(
          allowedMethods.includes(method.toLowerCase()),
          `Missing ${method} in Access-Control-Allow-Methods: ${contextPreflight.headers.get("access-control-allow-methods")}`
        );
      }

      const allowedHeaders = parseCsvHeader(contextPreflight.headers.get("access-control-allow-headers"));
      assert.ok(!allowedHeaders.includes("*"), "Wildcard '*' in Access-Control-Allow-Headers is prohibited");
      for (const header of REQUIRED_ALLOW_HEADERS) {
        assert.ok(
          allowedHeaders.includes(header.toLowerCase()),
          `Missing ${header} in Access-Control-Allow-Headers: ${contextPreflight.headers.get("access-control-allow-headers")}`
        );
      }

      // 2. Real preflight for PATCH O2C mutation (draft edit with X-Request-Hash & Idempotency-Key)
      const patchPreflight = await fetch(`${baseUrl}/api/v1/entities/${aeId}/sales-invoices/${randomUUID()}`, {
        method: "OPTIONS",
        headers: {
          Origin: allowedOrigin,
          "Access-Control-Request-Method": "PATCH",
          "Access-Control-Request-Headers": requestedHeaders,
        },
      });
      assert.equal(patchPreflight.status, 204);
      assert.equal(patchPreflight.headers.get("access-control-allow-origin"), allowedOrigin);

      // 3. Disallowed Origin MUST be rejected with HTTP 403 and NO Access-Control-Allow-Origin
      const blockedPreflight = await fetch(`${baseUrl}/api/v1/entities/${aeId}/context`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://untrusted-attacker.example",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": requestedHeaders,
        },
      });
      assert.equal(blockedPreflight.status, 403);
      assert.equal(blockedPreflight.headers.get("access-control-allow-origin"), null);
      assert.equal(blockedPreflight.headers.get("access-control-allow-headers"), null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("prohibits wildcard CORS origins fail-closed", () => {
    assert.throws(
      () => createMizanBackendApp(createDummyDeps(["*"])),
      /PROHIBITED_CORS_WILDCARD/
    );
    assert.throws(
      () => createMizanBackendApp(createDummyDeps(["https://*.mizan.example"])),
      /PROHIBITED_CORS_WILDCARD/
    );
  });
});
