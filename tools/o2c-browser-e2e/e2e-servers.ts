import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createMizanBackendApp,
  createMizanNodeHttpServer,
  createNodePgRunner,
  createPgMembershipStore,
  createPgPersistencePort,
  runForwardOnlyMigrations,
  withTenantAppTransaction,
  type SqlExecutor,
  type TokenVerifier,
} from "../../backend-core/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const webAppDir = path.join(repoRoot, "web-app");
const harnessDir = path.join(__dirname, "harness");
const artifactsDir = path.join(__dirname, "artifacts");

interface MinimalPgPoolClient {
  query<Row = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[]
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
  release(): void;
}

interface MinimalPgPool {
  query<Row = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[]
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
  connect(): Promise<MinimalPgPoolClient>;
  on(event: "error", listener: (err: Error) => void): unknown;
  end(): Promise<void>;
}

type MinimalPgPoolConstructor = new (config: {
  connectionString: string;
  max?: number;
}) => MinimalPgPool;

const backendRequire = createRequire(path.join(repoRoot, "backend-core/package.json"));
const webRequire = createRequire(path.join(webAppDir, "package.json"));
const { Pool } = backendRequire("pg") as { Pool: MinimalPgPoolConstructor };

async function main(): Promise<void> {
  const dbUrl = process.env["DATABASE_URL"]?.trim();
  if (!dbUrl) {
    throw new Error(
      "FAIL_CLOSED: DATABASE_URL is required for Live PostgreSQL Browser E2E (no PGlite/Mock DB fallback)."
    );
  }

  mkdirSync(artifactsDir, { recursive: true });

  const parsedUrl = new URL(dbUrl);
  const tempDbName = `mizan_e2e_browser_${randomBytes(4).toString("hex")}`.toLowerCase();
  const maintUrl = new URL(dbUrl);
  maintUrl.pathname = "/postgres";

  const maintPool = new Pool({ connectionString: maintUrl.toString(), max: 2 });
  await maintPool.query(`
    DO $$
    BEGIN
      BEGIN CREATE ROLE mizan_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END;
      BEGIN CREATE ROLE mizan_internal NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END;
      BEGIN CREATE ROLE mizan_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END;
    END $$;
  `);
  await maintPool.query(`CREATE DATABASE ${tempDbName}`);

  parsedUrl.pathname = `/${tempDbName}`;
  const pool = new Pool({ connectionString: parsedUrl.toString(), max: 10 });
  let isClosing = false;
  pool.on("error", (err: Error) => {
    const pgErr = err as { code?: string };
    if (!(isClosing && pgErr.code === "57P01")) {
      console.error("[e2e-servers] pg.Pool error:", err.message);
    }
  });

  const adminExec: SqlExecutor = {
    async query<T = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
      const res = await pool.query<T>(text, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.rowCount };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
  };
  const runner = createNodePgRunner(pool as unknown as Parameters<typeof createNodePgRunner>[0]);

  // 1. Run forward-only migrations 0001..0013
  const migrationsDir = path.join(repoRoot, "backend-core/src/db/migrations");
  const migs = await runForwardOnlyMigrations(adminExec, migrationsDir);
  if (migs.length < 13) {
    throw new Error(`Expected >= 13 migrations, applied ${migs.length}`);
  }

  // 2. Seed deterministic O2C world + Explicit Opening Stock Precondition
  const today = new Date().toISOString().slice(0, 10);
  const year = today.slice(0, 4);
  const periodStart = `${year}-01-01`;
  const periodEnd = `${year}-12-31`;

  const wsId = randomUUID();
  const aeA = randomUUID();
  const legalA = randomUUID();
  const siteA = randomUUID();
  const openPeriodA = randomUUID();
  const ownerId = randomUUID();
  const arAccA = randomUUID();
  const cashAccGlA = randomUUID();
  const revAccA = randomUUID();
  const taxOutAccA = randomUUID();
  const cogsAccA = randomUUID();
  const invAccA = randomUUID();
  const equityAccA = randomUUID();
  const apAccA = randomUUID();
  const cashAccountIdA = randomUUID();
  const uomId = randomUUID();
  const stockItemId = randomUUID();
  const warehouseId = randomUUID();

  await adminExec.query(
    `INSERT INTO public.principals (id, firebase_uid, username, display_name, email, status)
     VALUES ($1, 'fb-e2e-owner-a', 'e2e_owner', 'Nadia E2E Owner', 'owner.e2e@mizan.test', 'active')`,
    [ownerId]
  );

  await adminExec.query(
    `INSERT INTO public.workspaces (
       id, workspace_type, display_name,
       created_by_user_id, created_by_name, updated_by_user_id, updated_by_name
     ) VALUES ($1, 'organization', 'MIZAN Browser E2E Workspace', $2, 'Nadia E2E Owner', $2, 'Nadia E2E Owner')`,
    [wsId, ownerId]
  );

  await adminExec.query(
    `INSERT INTO public.accounting_entities (
       id, workspace_id, entity_type, display_name, setup_state, base_currency_code, entity_timezone,
       created_by_user_id, created_by_name, updated_by_user_id, updated_by_name
     ) VALUES ($1, $2, 'business', 'Al-Mizan Saudi Trading', 'configured', 'SAR', 'Asia/Riyadh', $3, 'Nadia E2E Owner', $3, 'Nadia E2E Owner')`,
    [aeA, wsId, ownerId]
  );

  await adminExec.query(
    `INSERT INTO public.legal_entities (id, workspace_id, legal_name, country_code)
     VALUES ($1, $2, 'Al-Mizan Saudi Trading LLC', 'SA')`,
    [legalA, wsId]
  );
  await adminExec.query(
    `INSERT INTO public.accounting_entity_legal_entity_links (accounting_entity_id, legal_entity_id)
     VALUES ($1, $2)`,
    [aeA, legalA]
  );
  await adminExec.query(
    `INSERT INTO public.sites (id, accounting_entity_id, code, display_name, is_main, is_active)
     VALUES ($1, $2, 'RUH', 'Riyadh HQ', true, true)`,
    [siteA, aeA]
  );
  await adminExec.query(
    `INSERT INTO public.accounting_entity_memberships (accounting_entity_id, principal_id, role_code, status)
     VALUES ($1, $2, 'owner', 'active')`,
    [aeA, ownerId]
  );
  await adminExec.query(
    `INSERT INTO public.currencies (accounting_entity_id, code, name, symbol, minor_unit_scale, display_scale, is_base)
     VALUES ($1, 'SAR', 'Saudi Riyal', 'ر.س', 2, 2, true)`,
    [aeA]
  );
  await adminExec.query(
    `INSERT INTO public.fiscal_periods (id, accounting_entity_id, code, name, start_date, end_date, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'open')`,
    [openPeriodA, aeA, `FY-${year}`, `Fiscal Year ${year}`, periodStart, periodEnd]
  );
  await adminExec.query(
    `INSERT INTO public.ledger_accounts (id, accounting_entity_id, code, name, account_class, normal_side, currency_code, is_postable, is_active) VALUES
       ($1, $9, '1100', 'Accounts Receivable Control', 'asset', 'debit', 'SAR', true, true),
       ($2, $9, '1010', 'Main Cash Box SAR', 'asset', 'debit', 'SAR', true, true),
       ($3, $9, '4100', 'Product Sales Revenue', 'revenue', 'credit', 'SAR', true, true),
       ($4, $9, '2200', 'VAT Output Payable', 'liability', 'credit', 'SAR', true, true),
       ($5, $9, '5100', 'Cost of Goods Sold', 'expense', 'debit', 'SAR', true, true),
       ($6, $9, '1300', 'Merchandise Inventory Control', 'asset', 'debit', 'SAR', true, true),
       ($7, $9, '3100', 'Owner Opening Capital', 'equity', 'credit', 'SAR', true, true),
       ($8, $9, '2100', 'Accounts Payable Control', 'liability', 'credit', 'SAR', true, true)`,
    [arAccA, cashAccGlA, revAccA, taxOutAccA, cogsAccA, invAccA, equityAccA, apAccA, aeA]
  );
  await adminExec.query(
    `INSERT INTO public.posting_maps (accounting_entity_id, mapping_key, account_id, is_active, updated_by_user_id) VALUES
       ($1, 'ar_control', $2, true, $9),
       ($1, 'cash_control', $3, true, $9),
       ($1, 'sales_revenue', $4, true, $9),
       ($1, 'tax_output', $5, true, $9),
       ($1, 'cogs', $6, true, $9),
       ($1, 'inventory_control', $7, true, $9),
       ($1, 'ap_control', $8, true, $9)`,
    [aeA, arAccA, cashAccGlA, revAccA, taxOutAccA, cogsAccA, invAccA, apAccA, ownerId]
  );
  await adminExec.query(
    `INSERT INTO public.cash_accounts (id, accounting_entity_id, code, name, ledger_account_id, currency_code, is_active)
     VALUES ($1, $2, 'CSH-RUH-1', 'Riyadh Main Cashbox', $3, 'SAR', true)`,
    [cashAccountIdA, aeA, cashAccGlA]
  );
  await adminExec.query(
    `INSERT INTO public.tax_rates (accounting_entity_id, code, name, rate_bps, country_code, is_zatca_applicable, is_active, created_by_user_id)
     VALUES ($1, 'VAT-15', 'Saudi Standard VAT 15%', 1500, 'SA', true, true, $2)`,
    [aeA, ownerId]
  );

  // Explicit Test Precondition: UOM + Stock Item + Active Warehouse + Opening FIFO Stock (10.00 units @ 6000 minor = 60000 minor)
  await withTenantAppTransaction(runner, aeA, async (tx) => {
    await tx.query(
      `INSERT INTO public.units_of_measure (id, accounting_entity_id, code, name, unit_scale)
       VALUES ($1, $2, 'PCS', 'Piece', 2)`,
      [uomId, aeA]
    );
    await tx.query(
      `INSERT INTO public.items (
         id, accounting_entity_id, sku, name, item_type, uom_id, valuation_method,
         default_unit_price_minor, inventory_account_id, cogs_account_id, revenue_account_id,
         is_active, version, created_at_utc, updated_at_utc
       ) VALUES ($1,$2,'SOLAR-5KW','Solar Inverter 5kW','stock',$3,'fifo',10000,$4,$5,$6,true,1,$7,$7)`,
      [stockItemId, aeA, uomId, invAccA, cogsAccA, revAccA, `${today}T00:00:00Z`]
    );
    await tx.query(
      `INSERT INTO public.warehouses (
         id, accounting_entity_id, site_id, code, name, status, allow_negative_stock,
         version, created_by_user_id, created_by_name, updated_by_user_id, updated_by_name,
         created_at_utc, updated_at_utc
       ) VALUES ($1,$2,$3,'WH-OPEN-01','Riyadh Main Warehouse','active',false,1,$4,'Nadia E2E Owner',$4,'Nadia E2E Owner',$5,$5)`,
      [warehouseId, aeA, siteA, ownerId, `${today}T00:00:00Z`]
    );

    const openSeqRes = await tx.query<{ seq: string }>(
      `SELECT public.fn_allocate_document_sequence($1::uuid, 'GLOBAL', 'JE_ENTRY_NUM')::text AS seq`,
      [aeA]
    );
    const openingJeId = randomUUID();
    await tx.query(
      `INSERT INTO public.journal_entries (
         id, accounting_entity_id, site_id, document_number, entry_number, fiscal_period_id,
         entry_date, description, idempotency_key, request_hash, entity_name_snapshot,
         created_by_user_id, created_by_name, created_by_role, updated_by_user_id, updated_by_name
       ) VALUES ($1,$2,$3,'JE-OPEN-0001',$6,$4,$5,'Opening Stock Precondition (10.00 x 60.00 SAR)',
                 'idem-e2e-open-inv-0001',repeat('a',64),'Al-Mizan Saudi Trading',$7,'Nadia E2E Owner','owner',$7,'Nadia E2E Owner')`,
      [openingJeId, aeA, siteA, openPeriodA, periodStart, openSeqRes.rows[0]!.seq, ownerId]
    );
    await tx.query(
      `INSERT INTO public.postings (
         accounting_entity_id, journal_entry_id, line_no, account_id, currency_code,
         amount_minor, exchange_rate, base_amount_minor, memo
       ) VALUES
         ($1,$2,1,$3,'SAR', 60000,1.000000, 60000,'Opening Inventory'),
         ($1,$2,2,$4,'SAR',-60000,1.000000,-60000,'Opening Equity')`,
      [aeA, openingJeId, invAccA, equityAccA]
    );
    const mvId = randomUUID();
    await tx.query(
      `INSERT INTO public.stock_movements (
         id, accounting_entity_id, document_number, item_id, warehouse_id, movement_type,
         quantity_scaled, unit_scale, unit_cost_minor, total_cost_minor,
         journal_entry_id, created_by_user_id, created_by_name, created_at_utc
       ) VALUES ($1,$2,'OPEN-INV-0001',$3,$4,'receipt',1000,2,6000,60000,$5,$6,'Nadia E2E Owner',$7)`,
      [mvId, aeA, stockItemId, warehouseId, openingJeId, ownerId, `${periodStart}T00:00:00Z`]
    );
    await tx.query(
      `INSERT INTO public.inventory_fifo_layers (
         accounting_entity_id, item_id, warehouse_id, source_movement_id,
         received_at_utc, initial_qty_scaled, remaining_qty_scaled, unit_scale, unit_cost_minor
       ) VALUES ($1,$2,$3,$4,$5,1000,1000,2,6000)`,
      [aeA, stockItemId, warehouseId, mvId, `${periodStart}T00:00:00Z`]
    );
    await tx.query(
      `INSERT INTO public.warehouse_stock (
         accounting_entity_id, warehouse_id, item_id, on_hand_qty_scaled, reserved_qty_scaled
       ) VALUES ($1,$2,$3,1000,0)`,
      [aeA, warehouseId, stockItemId]
    );
  });

  // 3. Generate per-run isolated test bearer token (NEVER persisted to production artifacts)
  const e2eTestToken = `tok-e2e-harness-${randomBytes(12).toString("hex")}`;
  const testOnlyVerifier: TokenVerifier = {
    async verifyBearerToken(token: string) {
      if (token !== e2eTestToken) {
        throw new Error("INVALID_OR_EXPIRED_FIREBASE_ID_TOKEN");
      }
      return {
        firebaseUid: "fb-e2e-owner-a",
        email: "owner.e2e@mizan.test",
        signInProvider: "password",
      };
    },
  };

  // 4. Start isolated Vite dev server serving HarnessApp + real O2cWorkspaceView + ReconciliationView + MizanWebApiClient
  const { createServer: createViteServer } = (await import(
    pathToFileURL(webRequire.resolve("vite")).href
  )) as { createServer: (cfg: Record<string, unknown>) => Promise<{ listen(port?: number): Promise<void>; close(): Promise<void>; httpServer: { address(): AddressInfo } | null }> };
  const reactMod = (await import(
    pathToFileURL(webRequire.resolve("@vitejs/plugin-react")).href
  )) as { default: (() => unknown) | { default: () => unknown } };
  const reactPlugin = typeof reactMod.default === "function" ? reactMod.default : reactMod.default.default;
  const twMod = (await import(
    pathToFileURL(webRequire.resolve("@tailwindcss/vite")).href
  )) as { default: (() => unknown) | { default: () => unknown } };
  const tailwindcss = typeof twMod.default === "function" ? twMod.default : twMod.default.default;

  const bootstrapPlugin = {
    name: "mizan-e2e-bootstrap-inject",
    transformIndexHtml(html: string) {
      const payload = JSON.stringify({
        bearerToken: e2eTestToken,
        uid: "fb-e2e-owner-a",
        email: "owner.e2e@mizan.test",
      });
      return html.replace(
        "<!--MIZAN_E2E_BOOTSTRAP-->",
        `<script>window.__MIZAN_E2E_CONFIG__ = ${payload};</script>`
      );
    },
  };

  const viteServer = await createViteServer({
    configFile: false,
    root: harnessDir,
    publicDir: path.join(webAppDir, "public"),
    plugins: [reactPlugin(), tailwindcss(), bootstrapPlugin],
    resolve: {
      alias: {
        react: path.join(webAppDir, "node_modules/react"),
        "react-dom": path.join(webAppDir, "node_modules/react-dom"),
        "lucide-react": path.join(webAppDir, "node_modules/lucide-react"),
      },
      dedupe: ["react", "react-dom"],
    },
    server: {
      host: "127.0.0.1",
      port: 0,
      hmr: false,
      fs: {
        allow: [repoRoot],
      },
    },
    logLevel: "error",
  });
  await viteServer.listen(0);
  const viteAddr = viteServer.httpServer?.address();
  if (!viteAddr) {
    throw new Error("Vite server failed to bind address.");
  }
  const viteOrigin = `http://127.0.0.1:${viteAddr.port}`;

  // 5. Start real node:http + Hono + Live PostgreSQL backend server
  const backendApp = createMizanBackendApp({
    tokenVerifier: testOnlyVerifier,
    membershipStore: createPgMembershipStore(runner),
    persistence: createPgPersistencePort(runner),
    allowedOrigins: [viteOrigin],
  });
  const nodeHttpServer = createMizanNodeHttpServer({
    app: backendApp,
    maxBodyBytes: 2 * 1024 * 1024,
  });

  const httpLogs: string[] = [];
  nodeHttpServer.on("request", (req, res) => {
    const start = Date.now();
    const method = req.method ?? "GET";
    const reqUrl = req.url ?? "/";
    const hasAuth = Boolean(req.headers["authorization"]);
    const hasReqHash = Boolean(req.headers["x-request-hash"]);
    const hasIdem = Boolean(req.headers["idempotency-key"]);
    res.on("finish", () => {
      const ms = Date.now() - start;
      httpLogs.push(
        `[${new Date().toISOString()}] ${method} ${reqUrl} -> ${res.statusCode} (${ms}ms) [auth=${hasAuth ? "Bearer:[REDACTED]" : "none"} hash=${hasReqHash} idem=${hasIdem}]`
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    nodeHttpServer.once("error", reject);
    nodeHttpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const apiAddr = nodeHttpServer.address() as AddressInfo;
  const apiOrigin = `http://127.0.0.1:${apiAddr.port}`;

  // Emit readiness line for Playwright test runner
  process.stdout.write(
    `MIZAN_E2E_READY:${JSON.stringify({
      webUrl: viteOrigin,
      apiUrl: apiOrigin,
      aeId: aeA,
      openPeriodId: openPeriodA,
      txDate: today,
      tempDbName,
    })}\n`
  );

  // Wait for CLOSE command on stdin or signal
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      if (chunk.includes("CLOSE")) finish();
    });
    process.stdin.on("end", finish);
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);
  });

  // 6. Capture Direct Live PostgreSQL DB Evidence + Sanitized HTTP Logs before dropping DB
  try {
    const dbEvidence = await withTenantAppTransaction(runner, aeA, async (tx) => {
      const reconAr = await tx.query(`SELECT * FROM public.v_reconciliation_ar WHERE accounting_entity_id = $1`, [aeA]);
      const reconAp = await tx.query(`SELECT * FROM public.v_reconciliation_ap WHERE accounting_entity_id = $1`, [aeA]);
      const reconInv = await tx.query(`SELECT * FROM public.v_reconciliation_inventory WHERE accounting_entity_id = $1`, [aeA]);
      const reconCash = await tx.query(`SELECT * FROM public.v_reconciliation_cash WHERE accounting_entity_id = $1`, [aeA]);

      const customers = await tx.query(
        `SELECT pl.code, wpi.display_name, pl.is_active
         FROM public.accounting_entity_party_links pl
         JOIN public.workspace_party_identities wpi ON wpi.id = pl.workspace_party_id
         WHERE pl.accounting_entity_id = $1`,
        [aeA]
      );
      const invoices = await tx.query(
        `SELECT document_number, status, (validated_at_utc IS NOT NULL) AS is_validated, subtotal_minor::text, tax_total_minor::text, grand_total_minor::text, journal_entry_id::text
         FROM public.sales_invoices
         WHERE accounting_entity_id = $1
         ORDER BY created_at_utc ASC`,
        [aeA]
      );
      const returns = await tx.query(
        `SELECT document_number, status, total_minor::text, journal_entry_id::text
         FROM public.sales_returns
         WHERE accounting_entity_id = $1
         ORDER BY created_at_utc ASC`,
        [aeA]
      );
      const receipts = await tx.query(
        `SELECT document_number, CASE WHEN reversal_of_id IS NULL THEN 'posted' ELSE 'reversed' END AS status, amount_minor::text, journal_entry_id::text
         FROM public.cash_receipts
         WHERE accounting_entity_id = $1
         ORDER BY created_at_utc ASC`,
        [aeA]
      );
      const allocations = await tx.query(
        `SELECT sales_invoice_id::text, cash_receipt_id::text, allocated_minor::text
         FROM public.invoice_payment_allocations
         WHERE accounting_entity_id = $1`,
        [aeA]
      );
      const stock = await tx.query(
        `SELECT i.sku, w.code AS warehouse_code, ws.on_hand_qty_scaled::text
         FROM public.warehouse_stock ws
         JOIN public.items i ON i.id = ws.item_id
         JOIN public.warehouses w ON w.id = ws.warehouse_id
         WHERE ws.accounting_entity_id = $1`,
        [aeA]
      );
      const jeBalance = await tx.query(
        `SELECT count(DISTINCT journal_entry_id)::int AS je_count, coalesce(sum(base_amount_minor), 0)::text AS net_base_minor
         FROM public.postings
         WHERE accounting_entity_id = $1`,
        [aeA]
      );

      return {
        captured_at_utc: new Date().toISOString(),
        temp_db_name: tempDbName,
        accounting_entity_id: aeA,
        opening_stock_precondition: {
          item_sku: "SOLAR-5KW",
          warehouse_code: "WH-OPEN-01",
          opening_qty_scaled: "1000",
          unit_cost_minor: "6000",
          opening_value_minor: "60000",
        },
        reconciliation_views: {
          ar: reconAr.rows,
          ap: reconAp.rows,
          inventory: reconInv.rows,
          cash: reconCash.rows,
        },
        customers: customers.rows,
        sales_invoices: invoices.rows,
        sales_returns: returns.rows,
        cash_receipts: receipts.rows,
        allocations: allocations.rows,
        warehouse_stock: stock.rows,
        gl_postings_check: jeBalance.rows[0] ?? null,
      };
    });

    writeFileSync(
      path.join(artifactsDir, "db-evidence.json"),
      JSON.stringify(dbEvidence, null, 2),
      "utf8"
    );
  } catch (err) {
    console.error("[e2e-servers] Failed to capture DB evidence:", err);
  }

  writeFileSync(
    path.join(artifactsDir, "backend-http.log"),
    `${httpLogs.join("\n")}\n`,
    "utf8"
  );

  // 7. Clean teardown
  isClosing = true;
  await viteServer.close();
  await new Promise<void>((resolve) => {
    nodeHttpServer.closeAllConnections?.();
    nodeHttpServer.close(() => resolve());
  });
  await pool.end();
  await maintPool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`);
  await maintPool.end();
}

main().catch((err) => {
  console.error("[e2e-servers] Fatal error:", err);
  process.exit(1);
});
