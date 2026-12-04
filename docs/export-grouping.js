import { layoutForAccount } from "./classification.js";
import { spreadsheetRow } from "./spreadsheet.js";

const description = (row) => row.description_lines.join(" ").toUpperCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const isFee = (row) => /^(?:DCC FEE NON HK MERCHANT|FEE OVERSEAS TXN IN HKD)\b/.test(description(row));
const cents = (amount) => Math.round(Number(amount) * 100);
const money = (value) => (value / 100).toFixed(2);

export function identifyCardFees(rows, decisions, separate) {
  const byScreenshot = new Map();
  const clean = (row) => row.direction === "out" && row.date_candidate &&
    row.currency === "HKD" && !row.review.length && row.amount;
  for (const row of rows) {
    if (!["hsbc-card", "hangseng-card"].includes(layoutForAccount(row.account)) || !clean(row)) continue;
    const duplicate = decisions.get(row.id).duplicate;
    const source = duplicate && row.decision !== "keep" ? duplicate.row : row;
    // An exact overlapping copy can show a fee beside its purchase, even
    // when the representative copy clips the purchase off the screen.
    if (!clean(source) || source.decision === "repeat" ||
        (source === row && row.decision === "repeat") ||
        (source !== row && (duplicate.reason !== "Matching date and description" ||
         source.date_candidate !== row.date_candidate || description(source) !== description(row)))) continue;
    const key = JSON.stringify([row.account, row.imageId, row.date_candidate]);
    if (!byScreenshot.has(key)) byScreenshot.set(key, []);
    byScreenshot.get(key).push(source);
  }

  const proposals = new Map();
  for (const candidates of byScreenshot.values()) {
    for (const [index, fee] of candidates.entries()) {
      if (!isFee(fee) || separate.has(fee.id)) continue;
      // Match the displayed fee to one nearby outgoing purchase at the
      // observed one percent rate, using cents to compare exact rounding.
      const purchases = candidates.filter((purchase) =>
        !isFee(purchase) && /^(?:SALES|APPLEPAY)\b/.test(description(purchase)) &&
        !description(purchase).includes("OCL OCTOPUS") && cents(fee.amount) > 0 &&
        cents(fee.amount) === Math.round(cents(purchase.amount) / 100));
      if (purchases.length !== 1 || ![candidates[index - 1], candidates[index + 1]].includes(purchases[0])) continue;
      const purchase = purchases[0];
      proposals.set(JSON.stringify([fee.id, purchase.id]), { fee, purchase });
    }
  }

  const pairs = new Map();
  const matches = [...proposals.values()];
  for (const pair of matches) {
    if (matches.some((other) => other !== pair &&
      (other.fee.id === pair.fee.id || other.purchase.id === pair.purchase.id))) continue;
    pairs.set(pair.fee.id, pair);
    pairs.set(pair.purchase.id, pair);
  }
  return pairs;
}

export function buildExportRows(ready, feePairs) {
  const entries = [];
  const dailyTraffic = new Map();
  for (const { row, classification } of ready) {
    const pair = feePairs.get(row.id);
    const fee = pair?.purchase.id === row.id ? pair.fee : null;
    const amount = fee ? money(cents(row.amount) + cents(fee.amount)) : row.amount;
    if (layoutForAccount(row.account) === "octopus" && row.direction === "out" &&
        classification.item === "Traffic") {
      const key = JSON.stringify([row.date_candidate, classification.from, classification.to]);
      const previous = dailyTraffic.get(key);
      if (previous) {
        previous.row.amount = money(cents(previous.row.amount) + cents(amount));
        previous.row.quickCheck = Boolean(previous.row.quickCheck || row.quickCheck);
        if (classification.remarks) previous.remarks.add(classification.remarks);
        continue;
      }
      const entry = { row: { ...row, amount }, classification, remarks: new Set(classification.remarks ? [classification.remarks] : []) };
      dailyTraffic.set(key, entry);
      entries.push(entry);
    } else {
      entries.push({ row: { ...row, amount }, classification });
    }
  }
  return entries.map(({ row, classification, remarks }) =>
    spreadsheetRow(row, remarks ? { ...classification, remarks: [...remarks].join(" / ") } : classification));
}
