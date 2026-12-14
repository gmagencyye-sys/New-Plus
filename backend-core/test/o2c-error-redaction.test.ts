import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { computeCanonicalRequestHash } from "../src/contracts/canonical-hash.js";
import {
  DEFAULT_MIGRATIONS_DIR,
  runForwardOnlyMigrations,
  type SqlExecutor,
} from "../src/db/pg-migrator.js";
import {
  createPgMembershipStore,
  createPgPersistencePort,
  createSingleExecutorPgRunner,
  type PgSessionRunner,
} from "../src/db/pg-repository.js";
import { createMizanBackendApp } from "../src/http/app.js";
import type { TokenVerifier } from "../src/security/trusted-context.js";

function assertRedactedResponseBody(rawText: string, extraForbidden: readonly string[] = []): void {
  const forbiddenPatterns: readonly RegExp[] = [
    /\bSELECT\b/i,
    /\bINSERT\b/i,
    /\bUPDATE\b/i,
    /\bDELETE\b/i,
    /\bFOREIGN KEY\b/i,
    /\bSQLSTATE\b/i,
    /\bsqlstate\b/i,
    /\bDETAIL:/i,
    /\bCONTEXT:/i,
    /\bconstraint\b/i,
    /\buq_[a-z0-9_]+\b/i,
    /\bfk_[a-z0-9_]+\b/i,
    /\bchk_[a-z0-9_]+\b/i,
    /\baccounting_entity_party_links\b/i,
    /\bsales_invoices\b/i,
    /\bsales_returns\b/i,
    /\bcash_receipts\b/i,
    /\binvoice_payment_allocations\b/i,
    /\bidempotency_records\b/i,
    /\brow-level security\b/i,
    /\bat Object\./i,
    /\bnode_modules\//i,
    /23505|23503|23514|42501|28P01/,
  ];
  for (const pat of forbiddenPatterns) {
    assert.equal(pat.test(rawText), false, `Response body leaked forbidden DB pattern ${pat}: ${rawText}`);
  }
  for (const s of extraForbidden) {
    assert.equal(rawText.includes(s), false, `Response body leaked forbidden string '${s}': ${rawText}`);
  }
}

function buildSignedCmdRequest(params: {
  readonly method: "POST" | "PATCH";
  readonly path: string;
  readonly aeId: string;
  readonly token: string;
  readonly idempotencyKey: string;
  readonly payload: unknown;
  readonly expectedVersion?: number;
}) {
  const { requestHash } = computeCanonicalRequestHash({
    method: params.method,
    path: params.path,
    accountingEntityId: params.aeId,
    payload: params.payload,
    ...(params.expectedVersion !== undefined ? { expectedVersion: params.expectedVersion } : {}),
  });
  return {
    method: params.method,
    headers: {
      Authorization: params.token,
      "Content-Type": "application/json",
      "Idempotency-Key": params.idempotencyKey,
      "X-Request-Hash": requestHash,
    },
    body: JSON.stringify({
      command_id: randomUUID(),
      execution_mode: "CLOUD_LINKED_ONLINE_CENTRAL",
      schema_version: 1,
      ...(params.expectedVersion !== undefined ? { expected_version: params.expectedVersion } : {}),
      payload: params.payload,
    }),
  };
}

async function createMinimalO2cTestDb() {
  const pglite = new PGlite({ extensions: { btree_gist } });
  const adminExec: SqlExecutor = {
    async query(text, params) {
      const res = await pglite.query(text, params ? [...params] : undefined);
      return { rows: res.rows as unknown[], rowCount: res.affectedRows ?? res.rows.length };
    },
    async exec(sql) {
      await pglite.exec(sql);
    },
  };
  await runForwardOnlyMigrations(adminExec, DEFAULT_MIGRATIONS_DIR);

  const wsId = randomUUID();
  const aeA = randomUUID();
  const siteA = randomUUID();
  const openPeriodA = randomUUID();
  const closedPeriodA = randomUUID();
  const ownerId = randomUUID();
  const accountantId = randomUUID();
  const viewerId = randomUUID();

  const arAccSar = randomUUID();
  const cashAccGlSar = randomUUID();
  const revAccSar = randomUUID();
  const taxOutAccSar = randomUUID();
  const arAccEur = randomUUID();
  const revAccEur = randomUUID();
  const cashAccountId = randomUUID();

  await adminExec.query(
    `INSERT INTO public.principals (id, firebase_uid, username, display_name, email, status) VALUES
       ($1, 'fb-red-owner', 'red_owner', 'Owner Redact', 'owner@redact.test', 'active'),
       ($2, 'fb-red-acc', 'red_acc', 'Accountant Redact', 'acc@redact.test', 'active'),
       ($3, 'fb-red-view', 'red_view', 'Viewer Redact', 'view@redact.test', 'active')`,
    [ownerId, accountantId, viewerId]
  );
  await adminExec.query(
    `INSERT INTO public.workspaces (id, workspace_type, display_name, created_by_user_id, created_by_name, updated_by_user_id, updated_by_name)
     VALUES ($1, 'organization', 'Redaction Test WS', $2, 'Owner Redact', $2, 'Owner Redact')`,
    [wsId, ownerId]
  );
  await adminExec.query(
    `INSERT INTO public.accounting_entities (
       id, workspace_id, entity_type, display_name, setup_state, base_currency_code, entity_timezone,
       created_by_user_id, created_by_name, updated_by_user_id, updated_by_name
     ) VALUES ($1, $2, 'business', 'Redaction Trading Co', 'configured', 'SAR', 'Asia/Riyadh', $3, 'Owner Redact', $3, 'Owner Redact')`,
    [aeA, wsId, ownerId]
  );
  await adminExec.query(
    `INSERT INTO public.sites (id, accounting_entity_id, code, display_name, is_main, is_active)
     VALUES ($1, $2, 'RUH', 'Riyadh HQ', true, true)`,
    [siteA, aeA]
  );
  await adminExec.query(
    `INSERT INTO public.accounting_entity_memberships (accounting_entity_id, principal_id, role_code, status) VALUES
       ($1, $2, 'owner', 'active'),
       ($1, $3, 'accountant', 'active'),
       ($1, $4, 'viewer', 'active')`,
    [aeA, ownerId, accountantId, viewerId]
  );
  await adminExec.query(
    `INSERT INTO public.currencies (accounting_entity_id, code, name, symbol, minor_unit_scale, display_scale, is_base) VALUES
       ($1, 'SAR', 'Saudi Riyal', 'SAR', 2, 2, true),
       ($1, 'EUR', 'Euro', 'EUR', 2, 2, false)`,
    [aeA]
  );
  await adminExec.query(
    `INSERT INTO public.fiscal_periods (id, accounting_entity_id, code, name, start_date, end_date, status) VALUES
       ($1, $3, '2026-03', 'March 2026', '2026-03-01', '2026-03-31', 'open'),
       ($2, $3, '2026-02', 'February 2026', '2026-02-01', '2026-02-28', 'closed')`,
    [openPeriodA, closedPeriodA, aeA]
  );
  await adminExec.query(
    `INSERT INTO public.ledger_accounts (id, accounting_entity_id, code, name, account_class, normal_side, currency_code, is_postable, is_active) VALUES
       ($1, $7, '1100', 'AR SAR', 'asset', 'debit', 'SAR', true, true),
       ($2, $7, '1010', 'Cash SAR', 'asset', 'debit', 'SAR', true, true),
       ($3, $7, '4100', 'Sales SAR', 'revenue', 'credit', 'SAR', true, true),
       ($4, $7, '2200', 'VAT SAR', 'liability', 'credit', 'SAR', true, true),
       ($5, $7, '1101', 'AR EUR', 'asset', 'debit', 'EUR', true, true),
       ($6, $7, '4101', 'Sales EUR', 'revenue', 'credit', 'EUR', true, true)`,
    [arAccSar, cashAccGlSar, revAccSar, taxOutAccSar, arAccEur, revAccEur, aeA]
  );
  await adminExec.query(
    `INSERT INTO public.posting_maps (accounting_entity_id, mapping_key, account_id, is_active, updated_by_user_id) VALUES
       ($1, 'ar_control', $2, true, $6),
       ($1, 'cash_control', $3, true, $6),
       ($1, 'sales_revenue', $4, true, $6),
       ($1, 'tax_output', $5, true, $6)`,
    [aeA, arAccSar, cashAccGlSar, revAccSar, taxOutAccSar, ownerId]
  );
  await adminExec.query(
    `INSERT INTO public.cash_accounts (id, accounting_entity_id, code, name, ledger_account_id, currency_code, is_active)
     VALUES ($1, $2, 'CSH-1', 'Main Cash', $3, 'SAR', true)`,
    [cashAccountId, aeA, cashAccGlSar]
  );

  const tokenVerifier: TokenVerifier = {
    async verifyBearerToken(token: string) {
      if (token === "tok-redact-owner") return { firebaseUid: "fb-red-owner", email: "owner@redact.test", signInProvider: "password" };
      if (token === "tok-redact-acc") return { firebaseUid: "fb-red-acc", email: "acc@redact.test", signInProvider: "password" };
      if (token === "tok-redact-view") return { firebaseUid: "fb-red-view", email: "view@redact.test", signInProvider: "password" };
      throw new Error("INVALID_TOKEN");
    },
  };

  return {
    pglite,
    adminExec,
    runner: createSingleExecutorPgRunner(adminExec),
    aeA,
    siteA,
    openPeriodA,
    closedPeriodA,
    arAccEur,
    revAccEur,
    cashAccountId,
    tokenVerifier,
  };
}

describe("P1 O2C — PostgreSQL Error Redaction & Remaining Boundary Guards", () => {
  it("redacts Unique (23505), FK (23503), Period Closed, and remaining O2C boundaries without leaking SQL/table/constraint details", async () => {
    const w = await createMinimalO2cTestDb();
    try {
      const app = createMizanBackendApp({
        tokenVerifier: w.tokenVerifier,
        membershipStore: createPgMembershipStore(w.runner),
        persistence: createPgPersistencePort(w.runner),
      });

      const custPath = `/api/v1/entities/${w.aeA}/customers`;
      const sinvPath = `/api/v1/entities/${w.aeA}/sales-invoices`;
      const crPath = `/api/v1/entities/${w.aeA}/cash-receipts`;
      const allocPath = `/api/v1/entities/${w.aeA}/allocations`;

      // 1. Create Customer
      const c1Res = await app.request(
        custPath,
        buildSignedCmdRequest({
          method: "POST",
          path: custPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-owner",
          idempotencyKey: "red-cust-0001",
          payload: { code: "CUST-DUP", display_name: "Redaction Customer" },
        })
      );
      assert.equal(c1Res.status, 201);
      const custId = ((await c1Res.json()) as { resource_id: string }).resource_id;

      // 2. Gap A: Unique Violation (23505) on duplicate customer code -> 409, no constraint name or SQL in body
      const dupRes = await app.request(
        custPath,
        buildSignedCmdRequest({
          method: "POST",
          path: custPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-owner",
          idempotencyKey: "red-cust-dup-0002",
          payload: { code: "CUST-DUP", display_name: "Duplicate Customer" },
        })
      );
      assert.equal(dupRes.status, 409);
      const dupRaw = await dupRes.text();
      assertRedactedResponseBody(dupRaw, ["Duplicate unique record"]);
      const dupJson = JSON.parse(dupRaw) as { error: { code: string; details: Record<string, unknown> } };
      assert.equal(dupJson.error.code, "CONFLICT");
      assert.equal(dupJson.error.details["conflict_reason"], "UNIQUE_VIOLATION");
      assert.equal("constraint" in dupJson.error.details, false);

      // 3. Gap A: Foreign Key Violation (23503) via non-existent party_id -> 404, no SQL/table in body
      const fkRes = await app.request(
        sinvPath,
        buildSignedCmdRequest({
          method: "POST",
          path: sinvPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-fk-sinv-0001",
          payload: {
            party_id: randomUUID(),
            fiscal_period_id: w.openPeriodA,
            issue_date: "2026-03-10",
            due_date: "2026-03-20",
            currency_code: "SAR",
            exchange_rate: "1.000000",
            lines: [{ description: "Service", quantity_scaled: "100", unit_scale: 2, unit_price_minor: "1000", tax_rate_bps: 0 }],
          },
        })
      );
      assert.equal(fkRes.status, 404);
      const fkRaw = await fkRes.text();
      assertRedactedResponseBody(fkRaw, ["Referenced resource not found in authorized entity scope:"]);
      const fkJson = JSON.parse(fkRaw) as { error: { code: string } };
      assert.equal(fkJson.error.code, "NOT_FOUND_OR_FORBIDDEN");

      // 4. Create Draft Sales Invoice (SAR) + verify Viewer forbidden on Validate/Archive/Allocate
      const draftInvRes = await app.request(
        sinvPath,
        buildSignedCmdRequest({
          method: "POST",
          path: sinvPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-inv-draft-0001",
          payload: {
            party_id: custId,
            fiscal_period_id: w.openPeriodA,
            issue_date: "2026-03-10",
            due_date: "2026-03-20",
            currency_code: "SAR",
            exchange_rate: "1.000000",
            lines: [{ description: "Consulting", quantity_scaled: "100", unit_scale: 2, unit_price_minor: "5000", tax_rate_bps: 0 }],
          },
        })
      );
      assert.equal(draftInvRes.status, 201);
      const draftInvId = ((await draftInvRes.json()) as { resource_id: string }).resource_id;

      const viewerValidate = await app.request(
        `${sinvPath}/${draftInvId}/validate`,
        buildSignedCmdRequest({
          method: "POST",
          path: `${sinvPath}/${draftInvId}/validate`,
          aeId: w.aeA,
          token: "Bearer tok-redact-view",
          idempotencyKey: "red-view-val-0001",
          payload: { confirm: true },
        })
      );
      assert.equal(viewerValidate.status, 403);

      const viewerArchive = await app.request(
        `${custPath}/${custId}/archive`,
        buildSignedCmdRequest({
          method: "POST",
          path: `${custPath}/${custId}/archive`,
          aeId: w.aeA,
          token: "Bearer tok-redact-view",
          idempotencyKey: "red-view-arch-0001",
          payload: { reason: "Unauthorized" },
        })
      );
      assert.equal(viewerArchive.status, 403);

      const viewerAlloc = await app.request(
        allocPath,
        buildSignedCmdRequest({
          method: "POST",
          path: allocPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-view",
          idempotencyKey: "red-view-alloc-0001",
          payload: {
            cash_receipt_id: randomUUID(),
            allocations: [{ sales_invoice_id: draftInvId, allocated_minor: "100" }],
          },
        })
      );
      assert.equal(viewerAlloc.status, 403);

      // 5. Create Draft Cash Receipt (SAR)
      const draftCrRes = await app.request(
        crPath,
        buildSignedCmdRequest({
          method: "POST",
          path: crPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-cr-draft-0001",
          payload: {
            party_id: custId,
            fiscal_period_id: w.openPeriodA,
            receipt_date: "2026-03-11",
            currency_code: "SAR",
            exchange_rate: "1.000000",
            amount_minor: "5000",
            cash_account_id: w.cashAccountId,
          },
        })
      );
      assert.equal(draftCrRes.status, 201);
      const draftCrId = ((await draftCrRes.json()) as { resource_id: string }).resource_id;

      // 6. Gap D: Allocating draft invoice + draft receipt MUST fail with 0 allocations in DB
      const postInvRes = await app.request(
        `${sinvPath}/${draftInvId}/post`,
        buildSignedCmdRequest({
          method: "POST",
          path: `${sinvPath}/${draftInvId}/post`,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-inv-post-0001",
          payload: { confirm_post: true },
        })
      );
      assert.equal(postInvRes.status, 200);

      // Duplicate posting with DIFFERENT idempotency key -> 409 ALREADY_POSTED, GL count unchanged
      const jeCountBefore = (await w.adminExec.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.journal_entries`)).rows[0]!.c;
      const dupPostRes = await app.request(
        `${sinvPath}/${draftInvId}/post`,
        buildSignedCmdRequest({
          method: "POST",
          path: `${sinvPath}/${draftInvId}/post`,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-inv-post-dup-0002",
          payload: { confirm_post: true },
        })
      );
      assert.equal(dupPostRes.status, 409);
      const jeCountAfter = (await w.adminExec.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.journal_entries`)).rows[0]!.c;
      assert.equal(jeCountAfter, jeCountBefore);

      // Allocating unposted (draft) cash receipt to posted invoice -> 404 (not in cash_receipts) & 0 allocations
      const allocDraftCrRes = await app.request(
        allocPath,
        buildSignedCmdRequest({
          method: "POST",
          path: allocPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-alloc-draft-cr-0001",
          payload: {
            cash_receipt_id: draftCrId,
            allocations: [{ sales_invoice_id: draftInvId, allocated_minor: "1000" }],
          },
        })
      );
      assert.equal(allocDraftCrRes.status, 404);
      assertRedactedResponseBody(await allocDraftCrRes.text());

      // Post cash receipt
      const postCrRes = await app.request(
        `${crPath}/${draftCrId}/post`,
        buildSignedCmdRequest({
          method: "POST",
          path: `${crPath}/${draftCrId}/post`,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-cr-post-0001",
          payload: { confirm_post: true },
        })
      );
      assert.equal(postCrRes.status, 200);
      const postedCrId = ((await postCrRes.json()) as { resource_id: string }).resource_id;

      // Create a second DRAFT invoice and attempt allocation to it -> 409 ALLOCATION_REQUIRES_POSTED_INVOICE
      const draftInv2Res = await app.request(
        sinvPath,
        buildSignedCmdRequest({
          method: "POST",
          path: sinvPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-inv2-draft-0001",
          payload: {
            party_id: custId,
            fiscal_period_id: w.openPeriodA,
            issue_date: "2026-03-11",
            due_date: "2026-03-21",
            currency_code: "SAR",
            exchange_rate: "1.000000",
            lines: [{ description: "Draft Only", quantity_scaled: "100", unit_scale: 2, unit_price_minor: "2000", tax_rate_bps: 0 }],
          },
        })
      );
      assert.equal(draftInv2Res.status, 201);
      const draftInv2Id = ((await draftInv2Res.json()) as { resource_id: string }).resource_id;

      const allocDraftInvRes = await app.request(
        allocPath,
        buildSignedCmdRequest({
          method: "POST",
          path: allocPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-alloc-draft-inv-0001",
          payload: {
            cash_receipt_id: postedCrId,
            allocations: [{ sales_invoice_id: draftInv2Id, allocated_minor: "1000" }],
          },
        })
      );
      assert.equal(allocDraftInvRes.status, 409);
      assertRedactedResponseBody(await allocDraftInvRes.text());

      // 7. Gap D + Gap A: Currency mismatch allocation (EUR invoice vs SAR receipt -> 422, redacted body, 0 DB rows)
      const eurInvDraftRes = await app.request(
        sinvPath,
        buildSignedCmdRequest({
          method: "POST",
          path: sinvPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-eur-inv-draft-0001",
          payload: {
            party_id: custId,
            fiscal_period_id: w.openPeriodA,
            issue_date: "2026-03-12",
            due_date: "2026-03-22",
            currency_code: "EUR",
            exchange_rate: "4.000000",
            lines: [{ description: "EUR Service", quantity_scaled: "100", unit_scale: 2, unit_price_minor: "1000", tax_rate_bps: 0 }],
          },
        })
      );
      assert.equal(eurInvDraftRes.status, 201);
      const eurInvId = ((await eurInvDraftRes.json()) as { resource_id: string }).resource_id;

      const postEurRes = await app.request(
        `${sinvPath}/${eurInvId}/post`,
        buildSignedCmdRequest({
          method: "POST",
          path: `${sinvPath}/${eurInvId}/post`,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-eur-inv-post-0001",
          payload: { confirm_post: true, ar_account_id: w.arAccEur, revenue_account_id: w.revAccEur },
        })
      );
      assert.equal(postEurRes.status, 200);

      const currMismatchRes = await app.request(
        allocPath,
        buildSignedCmdRequest({
          method: "POST",
          path: allocPath,
          aeId: w.aeA,
          token: "Bearer tok-redact-acc",
          idempotencyKey: "red-alloc-curr-mismatch-0001",
          payload: {
            cash_receipt_id: postedCrId,
            allocations: [{ sales_invoice_id: eurInvId, allocated_minor: "500" }],
          },
        })
      );
      assert.equal(currMismatchRes.status, 422);
      assertRedactedResponseBody(await currMismatchRes.text());

      const allocCount = (await w.adminExec.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.invoice_payment_allocations`)).rows[0]!.c;
      assert.equal(allocCount, "0");
    } finally {
      await w.pglite.close();
    }
  });

  it("redacts PG Check (23514), RLS (42501), Period/Immutability/Over-Return/Over-Allocation, and unexpected DB errors (500 INTERNAL with request_id)", async () => {
    const w = await createMinimalO2cTestDb();
    try {
      let nextInjectedError: unknown = null;
      const injectingRunner: PgSessionRunner = {
        async withTransaction(fn) {
          return w.runner.withTransaction(async (tx) => {
            if (nextInjectedError !== null) {
              const err = nextInjectedError;
              nextInjectedError = null;
              throw err;
            }
            return fn(tx);
          });
        },
      };

      const app = createMizanBackendApp({
        tokenVerifier: w.tokenVerifier,
        membershipStore: createPgMembershipStore(w.runner),
        persistence: createPgPersistencePort(injectingRunner),
      });

      const custPath = `/api/v1/entities/${w.aeA}/customers`;
      const cases: Array<{
        readonly label: string;
        readonly err: Error & { code?: string; constraint?: string };
        readonly expectedStatus: number;
        readonly expectedCode: string;
      }> = [
        {
          label: "PG 23514 Check Violation",
          err: Object.assign(
            new Error('new row for relation "sales_invoices" violates check constraint "chk_secret_rule" DETAIL: Failing row'),
            { code: "23514", constraint: "chk_secret_rule" }
          ),
          expectedStatus: 422,
          expectedCode: "VALIDATION_FAILED",
        },
        {
          label: "PG 42501 RLS Violation",
          err: Object.assign(
            new Error('new row violates row-level security policy for table "sales_invoices" CONTEXT: SQLSTATE 42501'),
            { code: "42501" }
          ),
          expectedStatus: 403,
          expectedCode: "FORBIDDEN",
        },
        {
          label: "PG PERIOD_CLOSED",
          err: Object.assign(
            new Error("PERIOD_CLOSED: table public.journal_entries period 2026-02 is closed CONTEXT: PL/pgSQL"),
            { code: "23514" }
          ),
          expectedStatus: 409,
          expectedCode: "PERIOD_CLOSED",
        },
        {
          label: "PG POSTED_DOCUMENT_IMMUTABLE",
          err: Object.assign(
            new Error("POSTED_DOCUMENT_IMMUTABLE: cannot mutate public.sales_invoices id=123"),
            { code: "23514" }
          ),
          expectedStatus: 409,
          expectedCode: "CONFLICT",
        },
        {
          label: "PG OVER_RETURN_FORBIDDEN",
          err: Object.assign(
            new Error("OVER_RETURN_FORBIDDEN: table sales_return_lines qty exceeded"),
            { code: "23514" }
          ),
          expectedStatus: 409,
          expectedCode: "CONFLICT",
        },
        {
          label: "PG RECEIPT_OVER_ALLOCATION",
          err: Object.assign(
            new Error("RECEIPT_OVER_ALLOCATION: cash_receipts id=999 remaining=0"),
            { code: "23514" }
          ),
          expectedStatus: 409,
          expectedCode: "CONFLICT",
        },
        {
          label: "Unexpected Internal DB Error",
          err: Object.assign(
            new Error("FATAL: password authentication failed for user mizan_app; SELECT * FROM secrets DETAIL: Bearer tok-secret"),
            { code: "28P01" }
          ),
          expectedStatus: 500,
          expectedCode: "INTERNAL",
        },
      ];

      for (const tc of cases) {
        nextInjectedError = tc.err;
        const reqId = `req-redact-${randomUUID()}`;
        const res = await app.request(custPath, {
          method: "GET",
          headers: {
            Authorization: "Bearer tok-redact-owner",
            "X-Request-Id": reqId,
          },
        });
        assert.equal(res.status, tc.expectedStatus, `${tc.label}: unexpected HTTP status`);
        const raw = await res.text();
        assertRedactedResponseBody(raw, ["chk_secret_rule", "Bearer tok-secret", "password authentication", "mizan_app", "secrets"]);
        const parsed = JSON.parse(raw) as {
          ok: boolean;
          error: { code: string; message: string; details: Record<string, unknown> };
          meta: { request_id: string };
        };
        assert.equal(parsed.ok, false);
        assert.equal(parsed.error.code, tc.expectedCode);
        assert.equal(parsed.meta.request_id, reqId);
        if (tc.expectedCode === "INTERNAL") {
          assert.equal(parsed.error.details["request_id"], reqId);
          assert.ok(parsed.error.message.includes(reqId));
        }
      }
    } finally {
      await w.pglite.close();
    }
  });
});
