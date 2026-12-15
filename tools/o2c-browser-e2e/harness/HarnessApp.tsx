import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDictionary, type LocaleCode } from "../../../web-app/src/domain/i18n";
import type { WorkspaceSectionId } from "../../../web-app/src/domain/modulesCatalog";
import {
  EntityScopedVolatileCache,
  createEmptyTenantContext,
  type ActiveTenantContext,
} from "../../../web-app/src/domain/onlineOnlyGuard";
import {
  BackendNotConfiguredError,
  MizanWebApiClient,
  type AuditEventRecord,
  type EntityContextData,
  type RbacCatalogResponse,
  type SubledgerReconciliationReport,
  type TrialBalanceRow,
} from "../../../web-app/src/api/mizanApiClient";
import type { AuthSessionSnapshot } from "../../../web-app/src/auth/firebaseAuth";
import { useOnlineStatus } from "../../../web-app/src/hooks/useOnlineStatus";
import { LayoutShell } from "../../../web-app/src/components/LayoutShell";
import { OverviewView } from "../../../web-app/src/components/OverviewView";
import { JournalLedgerView } from "../../../web-app/src/components/JournalLedgerView";
import { DebitNoteView } from "../../../web-app/src/components/DebitNoteView";
import { ReconciliationView } from "../../../web-app/src/components/ReconciliationView";
import { GovernanceRbacView } from "../../../web-app/src/components/GovernanceRbacView";
import { OperationalModuleView } from "../../../web-app/src/components/OperationalModuleView";
import {
  EMPTY_O2C_BUNDLE,
  O2cWorkspaceView,
  type O2cDataBundle,
} from "../../../web-app/src/components/o2c/O2cWorkspaceView";

declare global {
  interface Window {
    __MIZAN_E2E_CONFIG__?: {
      readonly bearerToken: string;
      readonly uid: string;
      readonly email: string;
    };
  }
}

export const HarnessApp: React.FC = () => {
  const [locale, setLocale] = useState<LocaleCode>("ar");
  const [darkMode, setDarkMode] = useState(false);
  const [activeSection, setActiveSection] = useState<WorkspaceSectionId>("overview");
  const [commercialSubTab, setCommercialSubTab] = useState<"o2c" | "debit_note">("o2c");

  const [apiBaseUrl, setApiBaseUrl] = useState<string>("");
  const [authSession] = useState<AuthSessionSnapshot>(() => {
    const cfg = window.__MIZAN_E2E_CONFIG__;
    return {
      configured: true,
      signedIn: Boolean(cfg?.bearerToken),
      uid: cfg?.uid ?? null,
      email: cfg?.email ?? null,
      displayName: "E2E Test Harness Principal",
    };
  });

  const [tenantContext, setTenantContext] = useState<ActiveTenantContext>(() =>
    createEmptyTenantContext()
  );
  const [entityContext, setEntityContext] = useState<EntityContextData | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncMessage, setLastSyncMessage] = useState<string | null>(null);

  const [trialBalanceRows, setTrialBalanceRows] = useState<TrialBalanceRow[]>([]);
  const [reconciliationReport, setReconciliationReport] =
    useState<SubledgerReconciliationReport | null>(null);
  const [rbacCatalog, setRbacCatalog] = useState<RbacCatalogResponse | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEventRecord[]>([]);
  const [o2cData, setO2cData] = useState<O2cDataBundle>(EMPTY_O2C_BUNDLE);

  const volatileCacheRef = useRef(new EntityScopedVolatileCache());
  const isOnline = useOnlineStatus();
  const dict = useMemo(() => getDictionary(locale), [locale]);

  const clearVolatileFinancialState = useCallback(() => {
    setEntityContext(null);
    setTrialBalanceRows([]);
    setReconciliationReport(null);
    setRbacCatalog(null);
    setAuditEvents([]);
    setO2cData(EMPTY_O2C_BUNDLE);
    setLastSyncMessage(null);
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === "ar" ? "rtl" : "ltr";
  }, [locale]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", darkMode);
  }, [darkMode]);

  const apiClient = useMemo(
    () =>
      new MizanWebApiClient({
        baseUrl: apiBaseUrl,
        getBearerToken: async () => window.__MIZAN_E2E_CONFIG__?.bearerToken ?? null,
        isOnline: () => isOnline,
      }),
    [apiBaseUrl, isOnline]
  );

  const handleUpdateConfig = (next: {
    apiBaseUrl: string;
    tenantContext: ActiveTenantContext;
  }) => {
    const entitySwitched = volatileCacheRef.current.setActiveEntity(
      next.tenantContext.accountingEntityId || null
    );
    if (entitySwitched) {
      clearVolatileFinancialState();
      setTenantContext({
        ...createEmptyTenantContext(),
        accountingEntityId: next.tenantContext.accountingEntityId,
        fiscalPeriodId: next.tenantContext.fiscalPeriodId,
      });
    } else {
      setTenantContext(next.tenantContext);
    }
    setApiBaseUrl(next.apiBaseUrl);
  };

  const handleWipeSession = async () => {
    volatileCacheRef.current.wipeAll();
    clearVolatileFinancialState();
    setTenantContext(createEmptyTenantContext());
  };

  const handleSyncFromBackend = useCallback(async () => {
    const aeId = tenantContext.accountingEntityId.trim();
    if (!apiBaseUrl.trim() || !aeId) {
      setLastSyncMessage(dict.unconfiguredTitle);
      return;
    }
    setIsSyncing(true);
    try {
      const ctxRes = await apiClient.getEntityContext(aeId);
      if (!ctxRes.ok || !ctxRes.data) {
        setLastSyncMessage(
          `HTTP ${ctxRes.status} (${ctxRes.errorCode ?? "ERROR"}): ${ctxRes.errorMessage ?? ""}`
        );
        return;
      }

      const ctxData = ctxRes.data;
      setEntityContext(ctxData);
      volatileCacheRef.current.set(aeId, "entity_context", ctxData);

      const defaultOpenPeriod =
        tenantContext.fiscalPeriodId.trim() ||
        ctxData.fiscal_periods.find((p) => p.status === "open")?.id ||
        "";
      const defaultSite = ctxData.sites.find((s) => s.is_active)?.id ?? "";

      setTenantContext({
        workspaceId: ctxData.workspace_id,
        accountingEntityId: ctxData.accounting_entity_id,
        accountingEntityName: ctxData.accounting_entity_name,
        fiscalPeriodId: defaultOpenPeriod,
        branchSiteId: defaultSite,
        countryCode: ctxData.country_code,
        currencyCode: ctxData.base_currency?.code ?? null,
        currencyScale: ctxData.base_currency?.minor_unit_scale ?? null,
        actorRoleCode: ctxData.actor.role_code,
        actorPermissions: ctxData.actor.permissions,
      });

      const [
        tbRes,
        recRes,
        rbacRes,
        auditRes,
        custRes,
        uomRes,
        itemRes,
        whRes,
        invRes,
        retRes,
        rcptRes,
        allocRes,
      ] = await Promise.all([
        apiClient.getTrialBalance(aeId),
        apiClient.getSubledgerReconciliation(aeId, false),
        apiClient.getRbacCatalog(aeId),
        apiClient.getAuditEvents(aeId, 50),
        apiClient.listCustomers(aeId, true),
        apiClient.listUoms(aeId),
        apiClient.listItems(aeId, true),
        apiClient.listWarehouses(aeId),
        apiClient.listSalesInvoices(aeId),
        apiClient.listSalesReturns(aeId),
        apiClient.listCashReceipts(aeId),
        apiClient.listAllocations(aeId),
      ]);

      if (tbRes.ok && tbRes.data) setTrialBalanceRows(tbRes.data.rows);
      if (recRes.ok && recRes.data) setReconciliationReport(recRes.data);
      if (rbacRes.ok && rbacRes.data) setRbacCatalog(rbacRes.data);
      if (auditRes.ok && auditRes.data) setAuditEvents(auditRes.data.events);

      setO2cData({
        customers: custRes.ok && custRes.data ? custRes.data.items : [],
        uoms: uomRes.ok && uomRes.data ? uomRes.data.items : ctxData.uoms,
        items: itemRes.ok && itemRes.data ? itemRes.data.items : [],
        warehouses: whRes.ok && whRes.data ? whRes.data.items : [],
        salesInvoices: invRes.ok && invRes.data ? invRes.data.items : [],
        salesReturns: retRes.ok && retRes.data ? retRes.data.items : [],
        cashReceipts: rcptRes.ok && rcptRes.data ? rcptRes.data.items : [],
        allocations: allocRes.ok && allocRes.data ? allocRes.data.items : [],
      });

      setLastSyncMessage(
        locale === "ar"
          ? `تم التحميل المباشر من الخادم للمنشأة ${ctxData.accounting_entity_name} (${ctxData.base_currency?.code ?? "—"})`
          : `Synced live from unified backend for ${ctxData.accounting_entity_name} (${ctxData.base_currency?.code ?? "—"})`
      );
    } catch (err) {
      const msg =
        err instanceof BackendNotConfiguredError
          ? dict.unconfiguredTitle
          : err instanceof Error
            ? err.message
            : "Unknown sync error";
      setLastSyncMessage(msg);
    } finally {
      setIsSyncing(false);
    }
  }, [
    apiBaseUrl,
    apiClient,
    dict.unconfiguredTitle,
    locale,
    tenantContext.accountingEntityId,
    tenantContext.fiscalPeriodId,
  ]);

  return (
    <LayoutShell
      locale={locale}
      dict={dict}
      darkMode={darkMode}
      isOnline={isOnline}
      canInstall={false}
      activeSection={activeSection}
      tenantContext={tenantContext}
      onSelectSection={setActiveSection}
      onToggleLocale={() => setLocale((prev) => (prev === "ar" ? "en" : "ar"))}
      onToggleDarkMode={() => setDarkMode((prev) => !prev)}
      onInstallPwa={() => {}}
      onWipeSession={() => {
        void handleWipeSession();
      }}
    >
      {activeSection === "overview" && (
        <OverviewView
          locale={locale}
          dict={dict}
          apiBaseUrl={apiBaseUrl}
          authSession={authSession}
          authError={null}
          authBusy={false}
          tenantContext={tenantContext}
          isSyncing={isSyncing}
          lastSyncMessage={lastSyncMessage}
          onUpdateConfig={handleUpdateConfig}
          onSignInEmail={async () => {}}
          onSignOut={handleWipeSession}
          onTriggerSync={() => {
            void handleSyncFromBackend();
          }}
          onNavigateSection={setActiveSection}
        />
      )}

      {activeSection === "ledger" && (
        <JournalLedgerView
          locale={locale}
          dict={dict}
          isOnline={isOnline}
          tenantContext={tenantContext}
          trialBalanceRows={trialBalanceRows}
          onPostJournal={async (payload) => {
            const res = await apiClient.postJournalEntry(
              tenantContext.accountingEntityId.trim(),
              payload
            );
            return res.ok ? `HTTP ${res.status}` : `HTTP ${res.status} ${res.errorCode}`;
          }}
        />
      )}

      {activeSection === "commercial" && (
        <div className="space-y-5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCommercialSubTab("o2c")}
              className={`px-3.5 py-2 rounded-md text-xs font-semibold ${
                commercialSubTab === "o2c"
                  ? "bg-[#155E59] text-white"
                  : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              {locale === "ar" ? "دورة المبيعات والتحصيل (O2C)" : "Order-to-Cash (O2C)"}
            </button>
            <button
              type="button"
              onClick={() => setCommercialSubTab("debit_note")}
              className={`px-3.5 py-2 rounded-md text-xs font-semibold ${
                commercialSubTab === "debit_note"
                  ? "bg-[#155E59] text-white"
                  : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              {locale === "ar" ? "إشعارات المدين المالية (M17)" : "Pure Financial Debit Notes (M17)"}
            </button>
          </div>

          {commercialSubTab === "o2c" ? (
            <O2cWorkspaceView
              locale={locale}
              isOnline={isOnline}
              tenantContext={tenantContext}
              entityContext={entityContext}
              apiClient={apiClient}
              data={o2cData}
              isLoading={isSyncing}
              onRefreshAll={handleSyncFromBackend}
            />
          ) : (
            <DebitNoteView
              locale={locale}
              dict={dict}
              isOnline={isOnline}
              tenantContext={tenantContext}
              onPostDebitNote={async () => "N/A"}
            />
          )}
        </div>
      )}

      {activeSection === "reconciliation" && (
        <ReconciliationView
          locale={locale}
          dict={dict}
          isOnline={isOnline}
          tenantContext={tenantContext}
          report={reconciliationReport}
          onRunReconciliation={async (strict) => {
            const res = await apiClient.getSubledgerReconciliation(
              tenantContext.accountingEntityId.trim(),
              strict
            );
            if (!res.ok) {
              throw new Error(
                `HTTP ${res.status} (${res.errorCode ?? "RECONCILIATION_ERROR"}): ${res.errorMessage ?? ""}`
              );
            }
            if (res.data) {
              setReconciliationReport(res.data);
            }
          }}
        />
      )}

      {activeSection === "governance" && (
        <GovernanceRbacView
          locale={locale}
          dict={dict}
          rbacCatalog={rbacCatalog}
          auditEvents={auditEvents}
        />
      )}

      {(activeSection === "inventory" || activeSection === "operations") && (
        <OperationalModuleView
          locale={locale}
          dict={dict}
          section={activeSection}
          isOnline={isOnline}
          onLookupIdempotency={async () => "N/A"}
        />
      )}
    </LayoutShell>
  );
};
