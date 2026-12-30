import { z } from 'zod';
import { runCloudCrossEngineWorkpaper, runCloudLiveGovRadar, runCloudTrialBalanceBridge } from './cloudComputeClient.mjs';

function parseMoney(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  let s = String(val).trim();
  if (!s || s === '-' || s === '--') return 0;
  let neg = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[$€£,\s]/g, '');
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return neg ? -n : n;
}

export function verifyLocalTrialBalanceTieOut(rawLedgerData) {
  let rows = [];
  if (Array.isArray(rawLedgerData)) {
    rows = rawLedgerData.map((r) => ({
      account: String(r.account_name || r.Account || r.name || ''),
      debit: parseMoney(r.debit ?? r.Debit ?? 0),
      credit: parseMoney(r.credit ?? r.Credit ?? 0),
    }));
  } else if (typeof rawLedgerData === 'string' && rawLedgerData.trim()) {
    const lines = rawLedgerData.trim().split(/\r?\n/).filter(Boolean);
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',');
      if (cols.length >= 3 && !cols[0].toLowerCase().startsWith('total')) {
        rows.push({
          account: cols[1] ? `${cols[0]} ${cols[1]}`.trim() : cols[0].trim(),
          debit: parseMoney(cols[cols.length - 2]),
          credit: parseMoney(cols[cols.length - 1]),
        });
      }
    }
  }
  const totalDebits = Number(rows.reduce((a, r) => a + r.debit, 0).toFixed(2));
  const totalCredits = Number(rows.reduce((a, r) => a + r.credit, 0).toFixed(2));
  const variance = Number((totalDebits - totalCredits).toFixed(2));
  return {
    execution_mode: 'LOCAL_KEYLESS_TB_TIEOUT',
    accounts_checked: rows.length,
    total_debits_usd: totalDebits,
    total_credits_usd: totalCredits,
    out_of_balance_variance_usd: variance,
    is_in_balance: Math.abs(variance) <= 1.0,
    next_step: 'Call bridge_quickbooks_xero_trial_balance_to_engine to map accounts into any BI-01..BI-167 statutory solver.',
  };
}

export function registerLedgerBridgeTools(server) {
  server.registerTool(
    'validate_quickbooks_xero_trial_balance_tieout',
    {
      title: 'Verify QuickBooks / Xero Trial Balance Debits == Credits Tie-Out (Keyless Local)',
      description:
        'Runs locally with no API key required. Verifies AICPA AU-C Sec. 500 double-entry balance (Total Debits == Total Credits) on QuickBooks, Xero, or NetSuite Trial Balance CSVs or JSON row arrays before statutory solver execution.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        raw_ledger_data: z.union([z.string(), z.array(z.record(z.any()))]).describe('Raw QuickBooks/Xero Trial Balance CSV string or array of {account_name, debit, credit} objects.'),
      },
    },
    async ({ raw_ledger_data }) => ({
      content: [{ type: 'text', text: JSON.stringify(verifyLocalTrialBalanceTieOut(raw_ledger_data), null, 2) }],
    })
  );

  server.registerTool(
    'bridge_quickbooks_xero_trial_balance_to_engine',
    {
      title: 'Bridge QuickBooks, Xero or NetSuite Trial Balance into BI-01..BI-167 Solvers (Cloud REST)',
      description:
        'Accepts raw QuickBooks Online CSV or quickbooks-mcp-server Report JSON, Xero CSV or @xeroapi/xero-mcp-server Trial Balance JSON, or NetSuite CSV; verifies Debits == Credits, rolls up US GAAP & IRC accounts, and executes any BI-01..BI-167 statutory solver (requires RAPIDAPI_KEY).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        raw_ledger_data: z.any().optional().describe('Raw QuickBooks/Xero/NetSuite CSV text or MCP JSON object (omit to run built-in 22-account sample Trial Balance).'),
        source_format: z.string().default('auto').describe('auto, quickbooks_csv, quickbooks_mcp_json, xero_mcp_json, xero_csv, or netsuite_csv.'),
        engine_code: z.string().default('BI-21').describe('Target solver (BI-01..BI-167), e.g. BI-21 (QoE), BI-01 (Borrowing Base), BI-07 (DCAA), BI-17 (ASC 842), BI-50 (R&D), BI-63 (ASC 740).'),
        jurisdiction: z.string().default('DE').describe('2-letter US State, DC, Territory, or US code.'),
        naics_or_sic: z.string().default('332710').describe('6-digit NAICS or 4-digit SIC code.'),
        override_inputs: z.record(z.any()).default({}).describe('Optional explicit parameter overrides merged after Chart-of-Accounts mapping.'),
      },
    },
    async (params) => {
      const res = await runCloudTrialBalanceBridge(params);
      return {
        isError: Boolean(res?.isError),
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  server.registerTool(
    'auto_generate_company_workpaper_cross_engine',
    {
      title: '1-Click Company, Ticker, EIN, Bank, Nonprofit or HTS -> Auto-Workpaper (Cloud REST)',
      description:
        'Accepts a single Company Name, Stock Ticker, 9-Digit EIN, FDIC Bank Name/CERT, IRS Form 990 Nonprofit, Federal Contractor, or USITC HTS Tariff Code (plus optional QuickBooks/Xero CSV for private firms), auto-hydrates verified figures across SEC 10-K XBRL, FDIC Call Reports, DOL Form 5500, IRS Form 990, SEC Form D, USAspending, USITC HTS & KYB/OFAC watchlists, and executes the optimal BI-01..BI-167 CPU solver ($0.00 billed if no filing exists).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        company_ticker_ein_or_name: z.string().default('CAT').describe('Company Name, Stock Ticker (CAT, AAPL), 9-Digit EIN, FDIC Bank Name/CERT, Nonprofit, or HTS Code (7208.10).'),
        engine_code: z.string().default('AUTO').describe('AUTO (picks best report from detected public filings) or explicit BI-01..BI-167.'),
        jurisdiction: z.string().default('DE').describe('Fallback 2-letter US State, DC, Territory, or US code.'),
        naics_or_sic: z.string().default('').describe('Optional 6-digit NAICS or 4-digit SIC override.'),
        raw_ledger_data: z.any().optional().describe('Optional QuickBooks/Xero Trial Balance CSV/JSON for private non-filing companies.'),
        structured_inputs: z.record(z.any()).default({}).describe('Optional explicit parameter overrides.'),
      },
    },
    async (params) => {
      const res = await runCloudCrossEngineWorkpaper(params);
      return {
        isError: Boolean(res?.isError),
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  server.registerTool(
    'query_live_us_gov_regulatory_tariff_and_bank_radar',
    {
      title: 'Query Live US .gov FDIC Bank Health, USITC Tariffs, BLS Inflation, Form 990 & FDA/CFPB Radar (Cloud REST)',
      description:
        'Queries official live U.S. federal APIs across 8 domains: fdic_bank_health (FDIC Call Reports & Tier-1 capital), usitc_tariffs (10-digit HTS duties + Ch. 99 surcharges), bls_cost_inflation (NAICS PPI & hourly wage YoY %), propublica_form_990 (IRS Form 990 nonprofit financials), usaspending_contracts (federal awards), fda_cfpb_watch (FDA recalls + CFPB complaints), cms_nppes_healthcare, and federal_register_radar.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        domain: z.enum([
          'fdic_bank_health',
          'usitc_tariffs',
          'bls_cost_inflation',
          'propublica_form_990',
          'usaspending_contracts',
          'fda_cfpb_watch',
          'cms_nppes_healthcare',
          'federal_register_radar',
        ]).default('fdic_bank_health').describe('Official .gov radar domain to query.'),
        query: z.string().default('EagleBank').describe('Entity name, FDIC CERT, 9-digit EIN, HTS tariff code/commodity, NAICS/sector, or rulemaking keyword.'),
      },
    },
    async (params) => {
      const res = await runCloudLiveGovRadar(params);
      return {
        isError: Boolean(res?.isError),
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );
}
