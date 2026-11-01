/**
 * Transaction extraction for Swile
 *
 * GET employee-bff-api.swile.co/api/operations/list-wallet-operations
 * (the endpoint behind the web app's wallet history) with cursor
 * pagination: `wallet_id`, `per` (max 100) and `before=<ISO datetime>`;
 * each page returns `hasMore` and the next `nextCursor`.
 *
 * Amounts are in cents. An operation can be split across wallets (meal
 * vouchers + card top-up), so the meal-voucher amount is the sum of its
 * transactions on that wallet.
 *
 * Operation types observed:
 *   Operations::Merchant → card payment at a merchant      (negative)
 *   Operations::Emission → employer top-up                 (positive)
 *
 * Transaction statuses: CAPTURED / VALIDATED are settled; AUTHORIZED is a
 * provisional "bank imprint" (restaurants pre-authorise a round amount,
 * then capture the real one), written as pending; declined, cancelled
 * or failed operations are skipped.
 *
 * Labels stay stable across API changes: when the existing CSV already
 * holds a settled row for the same date and amount, that row is reused
 * verbatim (title, type, id), so the storage merge sees no new row and
 * the finance app's (date, label, amount) dedup sees no new transaction.
 * (The former banking-api payments_history endpoint, dropped in Oct 2026,
 * used other labels and ids: "Carrefour City" is now "Carrefour".)
 */

import fs from "fs";
import { ENDPOINTS, HISTORY_PAGE_SIZE, MAX_PAGES } from "./config";
import { apiHeaders } from "./auth";
import { fetchWallets } from "./balances";
import { getLatestTransactionsFile } from "../../lib/storage";
import { BANK_IDS } from "../../lib/types";

const ACCOUNT_NAME = "Meal vouchers";

interface Money {
  value?: number;
}

interface OperationTransaction {
  status?: string;
  wallet?: { uuid?: string } | null;
  amount?: Money;
}

interface Operation {
  id?: string;
  type?: string;
  name?: string | null;
  date?: string;
  amount?: Money;
  transactions?: OperationTransaction[];
}

interface OperationsPage {
  hasMore?: boolean;
  nextCursor?: string | null;
  items?: Operation[];
}

export interface SwileTransaction {
  date: string; // ISO datetime
  amount: number; // signed: negative = spend, positive = credit
  title: string;
  type: string;
  status: "settled" | "pending";
  transactionId: string;
}

export const CSV_HEADER = [
  "date",
  "amount",
  "title",
  "type",
  "status",
  "transaction_id",
].join(";");

/** DD/MM/YYYY in local time */
function csvDate(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getDate()).padStart(2, "0")}/${String(
    d.getMonth() + 1
  ).padStart(2, "0")}/${d.getFullYear()}`;
}

function toCsvLine(t: SwileTransaction): string {
  const esc = (s: string) => s.replace(/;/g, ",").replace(/\n/g, " ");
  return [
    csvDate(t.date),
    t.amount.toFixed(2),
    esc(t.title),
    esc(t.type),
    t.status,
    esc(t.transactionId),
  ].join(";");
}

/** Legacy type names, kept so the finance app's mapping still applies */
function operationType(type: string | undefined): string {
  if (type === "Operations::Merchant") return "PAYMENT";
  if (type === "Operations::Emission") return "MEAL_VOUCHER_CREDIT";
  return (type ?? "OPERATION").replace(/^Operations::/, "").toUpperCase();
}

function parseOperation(
  op: Operation,
  walletId: string
): SwileTransaction | null {
  if (!op.id || !op.date) return null;

  const txs = op.transactions ?? [];
  const statuses = txs.map((t) => (t.status ?? "").toUpperCase());
  if (statuses.some((s) => /DECLIN|CANCEL|FAIL|REJECT/.test(s))) return null;

  const onWallet = txs.filter((t) => t.wallet?.uuid === walletId);
  const cents = onWallet.length
    ? onWallet.reduce((sum, t) => sum + Number(t.amount?.value ?? 0), 0)
    : Number(op.amount?.value ?? NaN);
  if (Number.isNaN(cents) || cents === 0) return null;

  const type = operationType(op.type);
  return {
    date: op.date,
    amount: cents / 100,
    title: op.name ?? type,
    type,
    status:
      statuses.length && statuses.every((s) => s === "AUTHORIZED")
        ? "pending"
        : "settled",
    transactionId: op.id,
  };
}

/** Fetches the full meal-voucher history, newest → oldest. */
export async function fetchAllTransactions(
  token: string,
  walletId: string
): Promise<SwileTransaction[]> {
  const transactions: SwileTransaction[] = [];
  const seen = new Set<string>();
  let before: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(ENDPOINTS.walletOperations);
    url.searchParams.set("wallet_id", walletId);
    url.searchParams.set("per", String(HISTORY_PAGE_SIZE));
    if (before) url.searchParams.set("before", before);

    const res = await fetch(url, {
      headers: {
        ...apiHeaders(token),
        "X-API-Version": "0",
        "Accept-Language": "fr-FR",
      },
    });
    if (!res.ok) {
      throw new Error(
        `list-wallet-operations failed (${res.status}): ${await res.text()}`
      );
    }
    const json = (await res.json()) as OperationsPage;

    for (const op of json.items ?? []) {
      const t = parseOperation(op, walletId);
      if (t && !seen.has(t.transactionId)) {
        seen.add(t.transactionId);
        transactions.push(t);
      }
    }

    if (!json.hasMore || !json.nextCursor || json.nextCursor === before) break;
    before = json.nextCursor;
  }

  return transactions;
}

/**
 * Settled rows of the existing CSV keyed by "date;amount", in file order
 * (newest first, like the API) so repeated same-day amounts pair up.
 */
function existingRows(): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  const file = getLatestTransactionsFile(BANK_IDS.SWILE, ACCOUNT_NAME);
  if (!file) return rows;

  const lines = fs.readFileSync(file.filePath, "utf-8").split("\n").slice(1);
  for (const raw of lines) {
    const line = raw.trim();
    const cols = line.split(";");
    if (cols.length < 6 || cols[4] !== "settled") continue;
    const key = `${cols[0]};${cols[1]}`;
    rows.set(key, [...(rows.get(key) ?? []), line]);
  }
  return rows;
}

export interface TransactionResult {
  accountName: string;
  csvContent: string;
  startDate: string;
}

export async function extractTransactions(
  token: string
): Promise<TransactionResult[]> {
  const wallet = (await fetchWallets(token)).find(
    (w) => w.type === "meal_voucher"
  );
  if (!wallet?.id) throw new Error("No meal-voucher wallet on the account");

  const items = await fetchAllTransactions(token, wallet.id);
  if (items.length === 0) return [];

  console.log(`Found ${items.length} transaction(s)`);

  const known = existingRows();
  const csvLines = [
    CSV_HEADER,
    ...items.map((t) => {
      if (t.status !== "settled") return toCsvLine(t);
      const key = `${csvDate(t.date)};${t.amount.toFixed(2)}`;
      return known.get(key)?.shift() ?? toCsvLine(t);
    }),
  ];
  const oldest = items[items.length - 1];
  const startDate = new Date(oldest.date).toISOString().split("T")[0];

  return [
    {
      accountName: ACCOUNT_NAME,
      csvContent: csvLines.join("\n"),
      startDate,
    },
  ];
}
