import { expect, test, type Locator, type Page } from "@playwright/test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifactsDir = path.join(__dirname, "artifacts");

interface ReadyPayload {
  readonly webUrl: string;
  readonly apiUrl: string;
  readonly aeId: string;
  readonly openPeriodId: string;
  readonly txDate: string;
  readonly tempDbName: string;
}

async function selectOptionContaining(select: Locator, substring: string): Promise<string> {
  const options = await select.locator("option").all();
  for (const opt of options) {
    const text = (await opt.textContent()) ?? "";
    const value = await opt.getAttribute("value");
    if (value && text.includes(substring)) {
      await select.selectOption(value);
      return value;
    }
  }
  throw new Error(`No <option> containing '${substring}' found in select.`);
}

async function connectAndSync(
  page: Page,
  apiUrl: string,
  aeId: string
): Promise<void> {
  await page.getByRole("button", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");

  await page.getByPlaceholder("https://api.example.com").fill(apiUrl);
  await page.getByPlaceholder("00000000-0000-4000-8000-000000000001").fill(aeId);
  await page.getByRole("button", { name: "Sync from Backend" }).click();

  await expect(page.getByText("SAR (10^2)").first()).toBeVisible();
  await expect(page.getByText("Country: SA")).toBeVisible();
  await expect(page.getByText("Synced live from unified backend for Al-Mizan Saudi Trading (SAR)")).toBeVisible();
}

async function confirmPostModal(page: Page, expectedDocNumber: string): Promise<void> {
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(expectedDocNumber);
  await dialog.locator('input[type="checkbox"]').check();
  await dialog.getByRole("button", { name: "Confirm & Post" }).click();
  await expect(dialog).toBeHidden();
}

test("MIZAN ERP O2C End-to-End Browser Flow (Chromium -> React O2cWorkspaceView -> MizanWebApiClient -> node:http -> Live PostgreSQL -> Zero-Variance Reconciliation)", async ({
  page,
}) => {
  const tsxBin = path.join(__dirname, "node_modules/.bin/tsx");
  const serverScript = path.join(__dirname, "e2e-servers.ts");
  const child: ChildProcessWithoutNullStreams = spawn(tsxBin, [serverScript], {
    cwd: __dirname,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrChunks: string[] = [];
  child.stderr.on("data", (d: Buffer) => {
    stderrChunks.push(d.toString("utf8"));
  });

  const ready = await new Promise<ReadyPayload>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for e2e-servers.ts readiness. stderr:\n${stderrChunks.join("")}`));
    }, 45_000);

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      for (const line of lines) {
        if (line.startsWith("MIZAN_E2E_READY:")) {
          clearTimeout(timer);
          resolve(JSON.parse(line.slice("MIZAN_E2E_READY:".length)) as ReadyPayload);
          return;
        }
      }
    });

    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`e2e-servers.ts exited prematurely (${code}). stderr:\n${stderrChunks.join("")}`));
    });
  });

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  try {
    // 1. Open Web UI & Sync Authoritative Entity Context (SAR, SA, Zero USD Defaults)
    await page.goto(ready.webUrl, { waitUntil: "networkidle" });
    await connectAndSync(page, ready.apiUrl, ready.aeId);

    // 2. Enter O2C Workspace
    await page.getByRole("button", { name: "Invoices & Debit Notes" }).click();
    await expect(page.getByRole("heading", { name: "Order-to-Cash Operational Cycle (O2C — V1.0)" })).toBeVisible();
    await expect(page.getByText("Authoritative Entity Context Required")).toHaveCount(0);

    // 3. Create Customer & Verify Persistence Across Refresh + Full Browser Reload
    await page.getByPlaceholder("Code (e.g. CUST-01)").fill("CUST-E2E-01");
    await page.getByPlaceholder("Customer Display Name").fill("Al-Ofoq Trading LLC");
    await page.getByPlaceholder("Tax ID (Optional)").fill("300011122200003");
    await page.getByPlaceholder("Phone").fill("+966501112223");
    await page.getByPlaceholder("Credit Limit (Minor)").fill("5000000");
    await page.getByRole("button", { name: "Create Customer" }).click();
    await expect(page.getByRole("status")).toContainText("Customer created and linked to entity.");

    await page.getByRole("button", { name: "Refresh O2C Data" }).click();
    await expect(page.getByRole("button", { name: "Refresh O2C Data" })).toBeEnabled();
    await expect(page.locator("table")).toContainText("CUST-E2E-01");
    await expect(page.locator("table")).toContainText("Al-Ofoq Trading LLC");

    // Full page reload to prove server-side PostgreSQL persistence
    await page.reload({ waitUntil: "networkidle" });
    await connectAndSync(page, ready.apiUrl, ready.aeId);
    await page.getByRole("button", { name: "Invoices & Debit Notes" }).click();
    await expect(page.locator("table")).toContainText("CUST-E2E-01");
    await expect(page.locator("table")).toContainText("Al-Ofoq Trading LLC");

    // 4. Items & Warehouses Tab: Verify pre-seeded opening-stock Stock Item/Warehouse & Create Item + Warehouse via UI
    await page.getByRole("button", { name: /Items & Warehouses/ }).click();
    await expect(page.getByText("SOLAR-5KW").first()).toBeVisible();
    await expect(page.getByText("WH-OPEN-01").first()).toBeVisible();

    const itemForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Create Item" }) });
    await itemForm.getByPlaceholder("SKU").fill("SRV-INSTALL-01");
    await itemForm.getByPlaceholder("Item Name").fill("Site Installation Fee");
    await itemForm.locator("select").nth(0).selectOption("service");
    await selectOptionContaining(itemForm.locator("select").nth(1), "PCS");
    await itemForm.getByPlaceholder("Default Price (Minor)").fill("5000");
    await selectOptionContaining(itemForm.locator("select").nth(2), "4100");
    await itemForm.getByRole("button", { name: "Create Item" }).click();
    await expect(page.getByRole("status")).toContainText("Item created successfully.");
    await expect(page.getByText("SRV-INSTALL-01")).toBeVisible();

    const whForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Create Warehouse" }) });
    await whForm.getByPlaceholder("Warehouse Code").fill("WH-JED-02");
    await whForm.getByPlaceholder("Warehouse Name").fill("Jeddah Logistics Hub");
    await whForm.getByRole("button", { name: "Create Warehouse" }).click();
    await expect(page.getByRole("status")).toContainText("Warehouse created.");
    await expect(page.getByText("WH-JED-02")).toBeVisible();

    // 5. Sales Invoices Tab: Create Draft #1 -> Edit -> Validate -> Confirm & Post
    await page.getByRole("button", { name: /Sales Invoices/ }).click();
    const invForm = page
      .locator("form")
      .filter({ has: page.getByRole("button", { name: /Create Draft Invoice|Save Draft/ }) });

    await selectOptionContaining(invForm.locator("select").nth(0), "CUST-E2E-01");
    await invForm.locator('input[type="date"]').nth(0).fill(ready.txDate);
    await invForm.locator('input[type="date"]').nth(1).fill(ready.txDate);
    await invForm.getByPlaceholder("Optional Notes").fill("E2E Initial Draft");

    await selectOptionContaining(invForm.locator("select").nth(1), "SOLAR-5KW");
    await selectOptionContaining(invForm.locator("select").nth(2), "WH-OPEN-01");
    await invForm.getByPlaceholder("Qty Scaled").fill("200");
    await invForm.getByPlaceholder("Unit Price (Minor)").fill("10000");
    await invForm.locator("select").nth(3).selectOption("1500");

    await invForm.getByRole("button", { name: "Create Draft Invoice" }).click();
    await expect(page.getByRole("status")).toContainText("Sales invoice draft created.");

    const invTable = page.locator("table").filter({ hasText: "Outstanding" });
    const inv1Row = invTable.locator("tbody tr").first();
    await expect(inv1Row).toContainText("DRAFT");
    await expect(inv1Row).toContainText("230.00 SAR");
    const inv1DocNo = ((await inv1Row.locator("td").first().textContent()) ?? "").trim();
    expect(inv1DocNo).toMatch(/^SINV-/);

    // Edit Draft #1 (2.00 -> 4.00 units => 460.00 SAR)
    await inv1Row.getByRole("button", { name: "Edit" }).click();
    await expect(invForm.getByRole("button", { name: "Save Draft" })).toBeVisible();
    await invForm.getByPlaceholder("Optional Notes").fill("E2E Updated Draft 4 Units");
    await invForm.getByPlaceholder("Qty Scaled").fill("400");
    await invForm.getByRole("button", { name: "Save Draft" }).click();
    await expect(page.getByRole("status")).toContainText("Sales invoice draft updated.");

    const inv1RowEdited = invTable.locator("tbody tr").filter({ hasText: inv1DocNo });
    await expect(inv1RowEdited).toContainText("460.00 SAR");

    // Validate Draft #1
    await inv1RowEdited.getByRole("button", { name: "Validate" }).click();
    await expect(page.getByRole("status")).toContainText(`Invoice ${inv1DocNo} validated.`);
    await expect(inv1RowEdited).toContainText("DRAFT (VALIDATED)");

    // Post Invoice #1 via explicit Confirmation Dialog
    await inv1RowEdited.getByRole("button", { name: "Post" }).click();
    await confirmPostModal(page, inv1DocNo);
    await expect(page.getByRole("status")).toContainText(`Sales Invoice ${inv1DocNo} posted to GL & Inventory.`);
    await expect(inv1RowEdited).toContainText("POSTED");
    await expect(inv1RowEdited).toContainText("460.00 SAR");

    // Create, Validate & Post Sales Invoice #2 (2.00 units => 230.00 SAR) for Cash Receipt Allocation
    await selectOptionContaining(invForm.locator("select").nth(0), "CUST-E2E-01");
    await invForm.locator('input[type="date"]').nth(0).fill(ready.txDate);
    await invForm.locator('input[type="date"]').nth(1).fill(ready.txDate);
    await selectOptionContaining(invForm.locator("select").nth(1), "SOLAR-5KW");
    await selectOptionContaining(invForm.locator("select").nth(2), "WH-OPEN-01");
    await invForm.getByPlaceholder("Qty Scaled").fill("200");
    await invForm.getByPlaceholder("Unit Price (Minor)").fill("10000");
    await invForm.locator("select").nth(3).selectOption("1500");
    await invForm.getByRole("button", { name: "Create Draft Invoice" }).click();
    await expect(page.getByRole("status")).toContainText("Sales invoice draft created.");

    const inv2Row = invTable.locator("tbody tr").filter({ hasText: "DRAFT" }).first();
    const inv2DocNo = ((await inv2Row.locator("td").first().textContent()) ?? "").trim();
    expect(inv2DocNo).not.toBe(inv1DocNo);
    await inv2Row.getByRole("button", { name: "Validate" }).click();
    await expect(inv2Row).toContainText("DRAFT (VALIDATED)");
    await inv2Row.getByRole("button", { name: "Post" }).click();
    await confirmPostModal(page, inv2DocNo);
    await expect(invTable.locator("tbody tr").filter({ hasText: inv2DocNo })).toContainText("POSTED");

    // 6. Sales Returns Tab: Partial Return (100) then Remaining Return (300) on Invoice #1
    await page.getByRole("button", { name: /Sales Returns/ }).click();
    const retForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Create Return Draft" }) });
    await selectOptionContaining(retForm.locator("select").nth(0), inv1DocNo);
    await expect(retForm.locator("select").nth(1)).toContainText("rem: 400");
    await selectOptionContaining(retForm.locator("select").nth(1), "rem: 400");
    await retForm.getByPlaceholder("Return Qty Scaled").fill("100");
    await retForm.locator('input[type="date"]').fill(ready.txDate);
    await retForm.getByPlaceholder("Return Reason *").fill("Partial return - 1 damaged unit");
    await retForm.getByRole("button", { name: "Create Return Draft" }).click();
    await expect(page.getByRole("status")).toContainText("Sales return draft created.");

    const retTable = page.locator("table").filter({ hasText: "Reason" });
    const ret1Row = retTable.locator("tbody tr").filter({ hasText: "Partial return - 1 damaged unit" });
    const ret1DocNo = ((await ret1Row.locator("td").first().textContent()) ?? "").trim();
    await ret1Row.getByRole("button", { name: "Post" }).click();
    await confirmPostModal(page, ret1DocNo);
    await expect(ret1Row.locator("td").nth(1)).toHaveText(/^posted$/i);
    await expect(ret1Row).toContainText("115.00 SAR");

    // Remaining Sales Return (300) — verifies refreshed remaining quantity rem: 300
    await expect(retForm.locator("select").nth(1)).toContainText("rem: 300");
    await selectOptionContaining(retForm.locator("select").nth(1), "rem: 300");
    await retForm.getByPlaceholder("Return Qty Scaled").fill("300");
    await retForm.locator('input[type="date"]').fill(ready.txDate);
    await retForm.getByPlaceholder("Return Reason *").fill("Remaining return - order closed");
    await retForm.getByRole("button", { name: "Create Return Draft" }).click();
    await expect(page.getByRole("status")).toContainText("Sales return draft created.");

    const ret2Row = retTable.locator("tbody tr").filter({ hasText: "Remaining return - order closed" });
    const ret2DocNo = ((await ret2Row.locator("td").first().textContent()) ?? "").trim();
    await ret2Row.getByRole("button", { name: "Post" }).click();
    await confirmPostModal(page, ret2DocNo);
    await expect(ret2Row.locator("td").nth(1)).toHaveText(/^posted$/i);
    await expect(ret2Row).toContainText("345.00 SAR");

    // 7. Cash Receipts Tab: Create Draft & Post (15000 minor = 150.00 SAR)
    await page.getByRole("button", { name: /Cash Receipts/ }).click();
    const rcptForm = page.locator("form").filter({ has: page.getByRole("button", { name: /Create Receipt Draft|Save Draft/ }) });
    await selectOptionContaining(rcptForm.locator("select").nth(0), "Al-Ofoq Trading LLC");
    await rcptForm.locator("select").nth(1).selectOption("cash");
    await selectOptionContaining(rcptForm.locator("select").nth(2), "CSH-RUH-1");
    await rcptForm.locator('input[type="date"]').fill(ready.txDate);
    await rcptForm.getByPlaceholder("Amount (Minor)").fill("15000");
    await rcptForm.getByPlaceholder("Reference").fill("E2E-RCPT-001");
    await rcptForm.getByRole("button", { name: "Create Receipt Draft" }).click();
    await expect(page.getByRole("status")).toContainText("Cash receipt draft created.");

    const rcptTable = page.locator("table").filter({ hasText: "Unallocated" });
    const rcptRow = rcptTable.locator("tbody tr").first();
    const rcptDocNo = ((await rcptRow.locator("td").first().textContent()) ?? "").trim();
    await expect(rcptRow.locator("td").nth(1)).toHaveText(/^draft$/i);
    await expect(rcptRow).toContainText("150.00 SAR");

    await rcptRow.getByRole("button", { name: "Post" }).click();
    await confirmPostModal(page, rcptDocNo);
    await expect(rcptRow.locator("td").nth(1)).toHaveText(/^posted$/i);
    const postedRcptDocNo = ((await rcptRow.locator("td").first().textContent()) ?? "").trim();
    expect(postedRcptDocNo).toMatch(/^RCPT-/);
    expect(postedRcptDocNo).not.toBe(rcptDocNo);

    // 8. Allocations Tab: Allocate Cash Receipt (15000) to Invoice #2
    await page.getByRole("button", { name: /Allocations/ }).click();
    const allocForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Apply Allocations" }) });
    await selectOptionContaining(allocForm.locator("select").nth(0), postedRcptDocNo);
    // Fully-returned Invoice #1 has 0 open balance so only Invoice #2 appears as open
    await expect(allocForm.locator("select").nth(1)).not.toContainText(inv1DocNo);
    await selectOptionContaining(allocForm.locator("select").nth(1), inv2DocNo);
    await allocForm.getByPlaceholder("Allocated Minor").fill("15000");
    await allocForm.getByRole("button", { name: "Apply Allocations" }).click();
    await expect(page.getByRole("status")).toContainText("Atomic receipt allocations applied.");

    const allocTable = page.locator("table").filter({ hasText: "Allocated" });
    await expect(allocTable).toContainText(postedRcptDocNo);
    await expect(allocTable).toContainText(inv2DocNo);
    await expect(allocTable).toContainText("150.00 SAR");

    // 9. Refresh O2C Data & Verify Updated Document States Across Tabs
    await page.getByRole("button", { name: "Refresh O2C Data" }).click();
    await expect(page.getByRole("button", { name: "Refresh O2C Data" })).toBeEnabled();
    await page.getByRole("button", { name: /Sales Invoices/ }).click();

    const inv1FinalRow = invTable.locator("tbody tr").filter({ hasText: inv1DocNo });
    await expect(inv1FinalRow).toContainText("POSTED");
    await expect(inv1FinalRow).toContainText("0.00 SAR");
    await inv1FinalRow.getByRole("button", { name: "Inspect" }).click();
    await expect(page.getByText(/Returned: 460\.00 SAR/)).toBeVisible();

    const inv2FinalRow = invTable.locator("tbody tr").filter({ hasText: inv2DocNo });
    await expect(inv2FinalRow).toContainText("POSTED");
    await expect(inv2FinalRow).toContainText("80.00 SAR");
    await inv2FinalRow.getByRole("button", { name: "Inspect" }).click();
    await expect(page.getByText(/Allocated: 150\.00 SAR/)).toBeVisible();

    await page.getByRole("button", { name: /Cash Receipts/ }).click();
    const rcptFinalRow = rcptTable.locator("tbody tr").filter({ hasText: postedRcptDocNo });
    await expect(rcptFinalRow.locator("td").nth(1)).toHaveText(/^posted$/i);
    await expect(rcptFinalRow).toContainText("0.00 SAR");

    // 10. Open ReconciliationView & Verify overall_status = RECONCILED and variance_minor = 0 (strict=true)
    await page.getByRole("button", { name: "Subledger Reconciliation" }).click();
    await page.locator('input[type="checkbox"]').check();
    const [strictReconRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes("/reconciliation/subledger-to-gl?strict=true") && res.request().method() === "GET"
      ),
      page.getByRole("button", { name: "Run Live Reconciliation" }).click(),
    ]);
    expect(strictReconRes.status()).toBe(200);

    await expect(page.getByText("RECONCILED").first()).toBeVisible();
    await expect(page.getByText("UNRECONCILED_FAIL_CLOSED")).toHaveCount(0);

    const reconTable = page.locator("table");
    const arRow = reconTable.locator("tbody tr").filter({ hasText: /^AR/ });
    const apRow = reconTable.locator("tbody tr").filter({ hasText: /^AP/ });
    const invReconRow = reconTable.locator("tbody tr").filter({ hasText: /^INVENTORY/ });
    const cashRow = reconTable.locator("tbody tr").filter({ hasText: /^CASH/ });

    // Expected Live Balances:
    //   AR: +46000 +23000 -11500 -34500 -15000 = 8000 (80.00 SAR)
    //   INVENTORY: +60000 -24000 -12000 +6000 +18000 = 48000 (480.00 SAR)
    //   CASH: +15000 (150.00 SAR)
    //   AP: 0 (0.00 SAR)
    //   ALL variance_minor = 0.00 SAR, status = RECONCILED
    await expect(arRow).toContainText("80.00");
    await expect(arRow).toContainText("0.00 SAR");
    await expect(arRow).toContainText("RECONCILED");

    await expect(apRow).toContainText("0.00");
    await expect(apRow).toContainText("0.00 SAR");
    await expect(apRow).toContainText("RECONCILED");

    await expect(invReconRow).toContainText("480.00");
    await expect(invReconRow).toContainText("0.00 SAR");
    await expect(invReconRow).toContainText("RECONCILED");

    await expect(cashRow).toContainText("150.00");
    await expect(cashRow).toContainText("0.00 SAR");
    await expect(cashRow).toContainText("RECONCILED");

    expect(pageErrors, `Unexpected browser page errors: ${pageErrors.join("; ")}`).toEqual([]);
    expect(consoleErrors, `Unexpected browser console errors: ${consoleErrors.join("; ")}`).toEqual([]);
  } finally {
    // Ask server runner to dump DB evidence + sanitized HTTP logs and clean up temp DB
    const exitPromise = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    if (!child.killed) {
      child.stdin.write("CLOSE\n");
      child.stdin.end();
    }
    const exitCode = await exitPromise;
    expect(exitCode).toBe(0);
  }

  // Verify direct PostgreSQL DB evidence captured on shutdown
  const evidencePath = path.join(artifactsDir, "db-evidence.json");
  expect(existsSync(evidencePath)).toBe(true);
  const dbEvidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
    reconciliation_views: {
      ar: Array<{ variance_minor: string | number; reconciled: boolean; subledger_minor: string | number; gl_minor: string | number }>;
      ap: Array<{ variance_minor: string | number; reconciled: boolean }>;
      inventory: Array<{ variance_minor: string | number; reconciled: boolean; subledger_minor: string | number; gl_minor: string | number }>;
      cash: Array<{ variance_minor: string | number; reconciled: boolean; subledger_minor: string | number; gl_minor: string | number }>;
    };
    sales_invoices: Array<{ status: string }>;
    sales_returns: Array<{ status: string }>;
    cash_receipts: Array<{ status: string }>;
    allocations: Array<{ allocated_minor: string }>;
    warehouse_stock: Array<{ on_hand_qty_scaled: string }>;
    gl_postings_check: { je_count: number; net_base_minor: string };
  };

  expect(String(dbEvidence.reconciliation_views.ar[0]?.variance_minor)).toBe("0");
  expect(String(dbEvidence.reconciliation_views.ar[0]?.subledger_minor)).toBe("8000");
  expect(String(dbEvidence.reconciliation_views.ar[0]?.gl_minor)).toBe("8000");

  expect(String(dbEvidence.reconciliation_views.ap[0]?.variance_minor)).toBe("0");

  expect(String(dbEvidence.reconciliation_views.inventory[0]?.variance_minor)).toBe("0");
  expect(String(dbEvidence.reconciliation_views.inventory[0]?.subledger_minor)).toBe("48000");
  expect(String(dbEvidence.reconciliation_views.inventory[0]?.gl_minor)).toBe("48000");

  expect(String(dbEvidence.reconciliation_views.cash[0]?.variance_minor)).toBe("0");
  expect(String(dbEvidence.reconciliation_views.cash[0]?.subledger_minor)).toBe("15000");
  expect(String(dbEvidence.reconciliation_views.cash[0]?.gl_minor)).toBe("15000");

  expect(dbEvidence.sales_invoices).toHaveLength(2);
  expect(dbEvidence.sales_returns).toHaveLength(2);
  expect(dbEvidence.cash_receipts).toHaveLength(1);
  expect(dbEvidence.allocations).toHaveLength(1);
  expect(dbEvidence.allocations[0]?.allocated_minor).toBe("15000");
  expect(dbEvidence.warehouse_stock[0]?.on_hand_qty_scaled).toBe("800");
  expect(dbEvidence.gl_postings_check.net_base_minor).toBe("0");
});
