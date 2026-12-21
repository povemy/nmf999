import React, { useState, useMemo } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  CheckCircle2,
  AlertCircle,
  Code2,
  Copy,
  Check,
  RefreshCw,
  X
} from 'lucide-react';

// Sample scenarios so you can test how the compact view handles
// unchanged data vs. when a financial drift/change occurs.
const SCENARIOS = {
  unchanged: {
    label: 'Unchanged (Your Data)',
    description: 'First and latest snapshots match exactly.',
    data: {
      first: {
        orderNumber: 'NM-103705',
        orderStatus: 'processing',
        lineAvailableAt: '2026-12-13T08:51:34.944Z',
        creditMinor: 8542,
        committedRefundMinor: 0,
        totalMinor: 8700,
        anchorsFound: []
      },
      latest: {
        orderNumber: 'NM-103705',
        orderStatus: 'processing',
        lineAvailableAt: '2026-12-13T08:51:34.944Z',
        creditMinor: 8542,
        committedRefundMinor: 0,
        totalMinor: 8700,
        anchorsFound: []
      }
    }
  },
  drifted: {
    label: 'Simulated Change / Drift',
    description: 'See how the UI highlights refunds, status changes, and anchors.',
    data: {
      first: {
        orderNumber: 'NM-103705',
        orderStatus: 'processing',
        lineAvailableAt: '2026-12-13T08:51:34.944Z',
        creditMinor: 8542,
        committedRefundMinor: 0,
        totalMinor: 8700,
        anchorsFound: []
      },
      latest: {
        orderNumber: 'NM-103705',
        orderStatus: 'partially_refunded',
        lineAvailableAt: '2026-12-13T08:51:34.944Z',
        creditMinor: 7042,
        committedRefundMinor: 1500,
        totalMinor: 8700,
        anchorsFound: ['stripe_re_3Qx9aL', 'ledger_tx_9021']
      }
    }
  }
};

// Helpers for human-readable formatting
const formatCurrency = (minor, currency = '$') => {
  const value = (minor ?? 0) / 100;
  return `${currency}${value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
};

const formatDate = (isoString) => {
  if (!isoString) return 'N/A';
  try {
    const date = new Date(isoString);
    return date.toLocaleString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short'
    });
  } catch {
    return isoString;
  }
};

const formatStatus = (status) => {
  if (!status) return 'Unknown';
  return status.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase());
};

const getDiffSummary = (first, latest) => {
  const fields = [
    { key: 'orderNumber', label: 'Order Number', type: 'text' },
    { key: 'orderStatus', label: 'Order Status', type: 'status' },
    { key: 'lineAvailableAt', label: 'Line Available At', type: 'date' },
    { key: 'creditMinor', label: 'Credit Amount', type: 'money' },
    { key: 'committedRefundMinor', label: 'Committed Refund', type: 'money' },
    { key: 'totalMinor', label: 'Order Total', type: 'money' },
    { key: 'anchorsFound', label: 'Integrity Anchors', type: 'array' }
  ];

  return fields.map((f) => {
    const a = first[f.key];
    const b = latest[f.key];
    const changed = JSON.stringify(a) !== JSON.stringify(b);
    return { ...f, first: a, latest: b, changed };
  });
};

// Reusable Raw JSON Drawer/Modal for auditors & engineers
function RawJsonPanel({ data, onClose }) {
  const [copied, setCopied] = useState(false);
  const jsonString = JSON.stringify(data, null, 2);

  const handleCopy = () => {
    navigator.clipboard.writeText(jsonString);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="mt-2 rounded-lg border border-slate-700 bg-slate-900 text-slate-100 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 bg-slate-800 border-b border-slate-700">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
          <Code2 className="w-3.5 h-3.5 text-emerald-400" />
          Raw JSON
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={handleCopy}
            className="flex items-center gap-1 px-2 py-0.5 text-[10px] rounded bg-slate-700 hover:bg-slate-600 text-slate-200 transition-colors"
          >
            {copied ? (
              <>
                <Check className="w-3 h-3 text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                Copy
              </>
            )}
          </button>
          <button
            onClick={onClose}
            className="p-0.5 rounded text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      <pre className="p-2.5 text-[11px] font-mono leading-snug overflow-x-auto text-emerald-300/90">
        {jsonString}
      </pre>
    </div>
  );
}

/* ============================================================================
 * Main Compact All-in-One Evidence Component
 * ============================================================================ */
export default function App() {
  const [scenarioKey, setScenarioKey] = useState('unchanged');
  const [showRawJson, setShowRawJson] = useState(false);

  const data = SCENARIOS[scenarioKey].data;
  const { first, latest } = data;

  const diff = useMemo(() => getDiffSummary(first, latest), [first, latest]);
  const changedCount = diff.filter((d) => d.changed).length;
  const hasChanges = changedCount > 0;

  const total = latest.totalMinor || 1;
  const creditPct = Math.min(100, (latest.creditMinor / total) * 100);
  const refundPct = Math.min(100, (latest.committedRefundMinor / total) * 100);
  const gapMinor = Math.max(0, latest.totalMinor - latest.creditMinor - latest.committedRefundMinor);
  const gapPct = Math.min(100, (gapMinor / total) * 100);

  const renderCell = (row, val) => {
    if (row.type === 'money') {
      return <span className="font-mono tabular-nums">{formatCurrency(val)}</span>;
    }
    if (row.type === 'date') {
      return <span className="tabular-nums">{formatDate(val)}</span>;
    }
    if (row.type === 'status') {
      return <span className="font-medium text-indigo-700">{formatStatus(val)}</span>;
    }
    if (row.type === 'array') {
      if (!val || val.length === 0) return <span className="text-slate-400">None</span>;
      return <span className="font-mono text-[10px]">{val.join(', ')}</span>;
    }
    return <span className="font-mono">{val}</span>;
  };

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900 p-3 font-sans flex items-start justify-center">
      <div className="w-full max-w-2xl space-y-2">
        {/* Single Minimalist Evidence Card */}
        <div className="bg-white border border-slate-200 rounded-lg shadow-xs overflow-hidden">
          {/* Compact Top Bar */}
          <div className="px-3 py-2 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {hasChanges ? (
                <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
              ) : (
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
              )}
              <span className="text-xs font-semibold text-slate-900">
                Evidence (append-only)
              </span>
              <span
                className={`px-1.5 py-0.5 text-[10px] font-medium rounded border ${
                  hasChanges
                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                }`}
              >
                {hasChanges ? `${changedCount} changed` : 'No drift'}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                onClick={() => setScenarioKey((k) => (k === 'unchanged' ? 'drifted' : 'unchanged'))}
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 transition-colors"
                title="Toggle between unchanged data and simulated drift"
              >
                <RefreshCw className="w-3 h-3" />
                {scenarioKey === 'unchanged' ? 'Simulate drift' : 'Reset data'}
              </button>
              <button
                onClick={() => setShowRawJson((v) => !v)}
                className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border transition-colors ${
                  showRawJson
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <Code2 className="w-3 h-3" />
                JSON
              </button>
            </div>
          </div>

          {/* Inline KPI Strip + Allocation Bar */}
          <div className="px-3 py-2 border-b border-slate-100 space-y-1.5">
            <div className="grid grid-cols-4 divide-x divide-slate-100 text-center">
              <div className="px-1">
                <div className="text-[10px] uppercase tracking-wide text-slate-400">Total</div>
                <div className="text-xs font-semibold font-mono text-slate-900 tabular-nums">
                  {formatCurrency(latest.totalMinor)}
                </div>
              </div>
              <div className="px-1">
                <div className="text-[10px] uppercase tracking-wide text-slate-400">Credit</div>
                <div className="text-xs font-semibold font-mono text-emerald-700 tabular-nums">
                  {formatCurrency(latest.creditMinor)}
                </div>
              </div>
              <div className="px-1">
                <div className="text-[10px] uppercase tracking-wide text-slate-400">Refund</div>
                <div className="text-xs font-semibold font-mono text-rose-700 tabular-nums">
                  {formatCurrency(latest.committedRefundMinor)}
                </div>
              </div>
              <div className="px-1">
                <div className="text-[10px] uppercase tracking-wide text-slate-400">Gap / Fees</div>
                <div className="text-xs font-semibold font-mono text-slate-600 tabular-nums">
                  {formatCurrency(gapMinor)}
                </div>
              </div>
            </div>

            {/* Thin Allocation Bar */}
            <div className="w-full h-1.5 rounded-full bg-slate-100 overflow-hidden flex">
              <div style={{ width: `${creditPct}%` }} className="bg-emerald-500 h-full transition-all duration-300" />
              <div style={{ width: `${refundPct}%` }} className="bg-rose-500 h-full transition-all duration-300" />
              <div style={{ width: `${gapPct}%` }} className="bg-slate-300 h-full transition-all duration-300" />
            </div>
          </div>

          {/* Dense Structured Comparison Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[10px] uppercase tracking-wider text-slate-500">
                  <th className="py-1.5 px-3 font-medium">Field</th>
                  <th className="py-1.5 px-3 font-medium">First</th>
                  <th className="py-1.5 px-3 font-medium">Latest</th>
                  <th className="py-1.5 px-3 font-medium text-right">State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {diff.map((row) => (
                  <tr
                    key={row.key}
                    className={row.changed ? 'bg-amber-50/50' : 'hover:bg-slate-50/50'}
                  >
                    <td className="py-1.5 px-3 font-medium text-slate-700 whitespace-nowrap">
                      {row.label}
                    </td>
                    <td className={`py-1.5 px-3 whitespace-nowrap ${row.changed ? 'text-slate-400 line-through' : 'text-slate-700'}`}>
                      {renderCell(row, row.first)}
                    </td>
                    <td className="py-1.5 px-3 whitespace-nowrap text-slate-900">
                      {renderCell(row, row.latest)}
                    </td>
                    <td className="py-1.5 px-3 text-right whitespace-nowrap">
                      {row.changed ? (
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-amber-700">
                          <AlertCircle className="w-3 h-3" /> Diff
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-600">
                          <CheckCircle2 className="w-3 h-3" /> OK
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Expandable Raw JSON */}
        {showRawJson && (
          <RawJsonPanel
            data={data}
            onClose={() => setShowRawJson(false)}
          />
        )}
      </div>
    </div>
  );
}