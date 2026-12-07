import { layoutForAccount } from "./classification.js";

export const columns = [
  "Date", "Item Name", "Remarks", "Account (Credit) (From)",
  "Account (Debit) (To)", "Quick Check", "Amount",
];

export function combineTransferRow(debit, credit) {
  const date = validDate(debit.date_candidate) ? debit.date_candidate : credit.date_candidate;
  const flags = validDate(date) ? debit.review.filter((flag) => !["date_missing", "dates_differ"].includes(flag)) : debit.review;
  return { ...debit, date_candidate: date, review: flags, quickCheck: Boolean(debit.quickCheck || credit.quickCheck) };
}

export function transferClassification(row, other, classification, labels) {
  const from = row.account;
  const to = other.account;
  if (!labels.includes(from) || !labels.includes(to)) return { status: "incomplete" };
  if (classification.item && classification.from === from && classification.to === to) return classification;
  const layout = layoutForAccount(to);
  const item = layout === "octopus" ? "Octopus Topup" : layout === "payme" ? "Topup" :
    ["hsbc-card", "hangseng-card"].includes(layout) ? "Credit Card Payment" : "Transfer";
  return { status: "transfer", item, remarks: "", from, to };
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function exportDisposition(row, status, classification, transferChoice) {
  if (row.decision === "repeat" || (status.transfer && transferChoice === "once" && row.direction === "in")) {
    return "excluded";
  }
  if (row.review.length || (status.duplicate && row.decision !== "keep") ||
      (status.transfer && !transferChoice) || status.transferOptions?.length || !classification.item || !classification.from ||
      !classification.to || classification.from === classification.to ||
      !validDate(row.date_candidate) || row.currency !== "HKD" ||
      !/^\d+(?:\.\d{1,2})?$/.test(row.amount || "") || !(Number(row.amount) > 0)) {
    return "review";
  }
  return "ready";
}

function safeText(value) {
  const text = String(value ?? "");
  // Preserve ordinary text when pasted into a spreadsheet, including formula-like names.
  return /^[\s\u200B\uFEFF]*[=+\-@]/u.test(text) ? "'" + text : text;
}

export function spreadsheetRow(row, classification) {
  return [row.date_candidate, safeText(classification.item), safeText(classification.remarks),
    safeText(classification.from), safeText(classification.to), row.quickCheck ? "TRUE" : "FALSE", row.amount];
}

export function clipboardRows(rows) {
  return rows.map((row) => row.map((cell) => cell.replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");
}

export function csvRows(rows) {
  return [columns, ...rows].map((row) => row.map((cell) =>
    /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell).join(",")).join("\r\n") + "\r\n";
}
