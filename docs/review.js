import { layoutForAccount } from "./classification.js";

const normalize = (value) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const description = (row) => normalize(row.description_lines.join(" "));

function bankReference(row) {
  if (layoutForAccount(row.account) !== "hsbc") return null;
  const detail = row.description_lines.join(" ").toUpperCase();
  // EPS contains a short terminal reference. A full text/date match is safer for EPS.
  return detail.match(/\b(?:HC[\dA-Z]{11,}|NB\d{9,}|T\d{6}[A-Z0-9]{4,})\b/)?.[0] ?? null;
}

function duplicateReason(left, right) {
  if (left.account !== right.account || left.imageId === right.imageId ||
      !left.direction || left.direction !== right.direction || !left.amount ||
      Number(left.amount) !== Number(right.amount)) return null;
  if (left.timestamp && right.timestamp) {
    return left.timestamp === right.timestamp ? "Matching transaction time" : null;
  }
  const leftRef = bankReference(left);
  const rightRef = bankReference(right);
  if (leftRef && rightRef) return leftRef === rightRef ? "Matching bank reference" : null;
  const text = description(left);
  if (!text || text !== description(right)) return null;
  if (left.date_candidate && right.date_candidate && left.date_candidate !== right.date_candidate) return null;
  return left.date_candidate && right.date_candidate ? "Matching date and description" : "Matching description with a missing date";
}

function findDuplicates(rows, statuses) {
  // Prefer the better dated copy when the same row straddles the top of a screen.
  const ordered = [...rows].sort((a, b) =>
    Number(Boolean(b.date_candidate)) - Number(Boolean(a.date_candidate)) ||
    Number(Boolean(b.timestamp)) - Number(Boolean(a.timestamp)) ||
    (a.review?.length ?? 0) - (b.review?.length ?? 0));
  const representatives = [];
  for (const row of ordered) {
    const candidates = representatives
      .map((other) => ({ other, reason: duplicateReason(row, other) }))
      .filter(({ reason }) => reason);
    if (candidates.length) {
      const [first] = candidates;
      statuses.get(row.id).duplicate = {
        row: first.other,
        reason: candidates.length > 1 ? "More than one matching row" : first.reason,
      };
    }
    // Keep ambiguous matches separate unless the reviewer decides to group them.
    if (!candidates.length || candidates.length > 1 || row.decision === "keep") representatives.push(row);
  }
}

function findTransfers(rows, statuses) {
  const eligible = rows.filter((row) => {
    const duplicate = statuses.get(row.id).duplicate;
    return row.decision === "repeat" ? false : !duplicate || row.decision === "keep";
  });
  const debitDestination = (row) => {
    const layout = layoutForAccount(row.account);
    if (layout === "hsbc" && description(row).startsWith("topaymehsbc")) return "payme";
    if (["hsbc-card", "hangseng-card"].includes(layout) && description(row).includes("ocloctopus")) return "octopus";
    return null;
  };
  const debits = eligible.filter((row) => row.direction === "out" && debitDestination(row));
  const credits = eligible.filter((row) => row.direction === "in" &&
    ((layoutForAccount(row.account) === "payme" && description(row).startsWith("topuphsbc")) ||
     (layoutForAccount(row.account) === "octopus" && description(row).includes("八達通卡有限公司"))));
  const links = new Map();
  for (const debit of debits) {
    links.set(debit.id, credits.filter((credit) => debit.amount &&
      layoutForAccount(credit.account) === debitDestination(debit) &&
      Number(debit.amount) === Number(credit.amount) &&
      (!credit.date_candidate || !debit.date_candidate || credit.date_candidate === debit.date_candidate)));
  }
  for (const debit of debits) {
    const matches = links.get(debit.id);
    if (matches.length !== 1) continue;
    const [credit] = matches;
    if (debits.filter((other) => links.get(other.id).includes(credit)).length !== 1) continue;
    statuses.get(debit.id).transfer = credit;
    statuses.get(credit.id).transfer = debit;
  }
}

export function reviewRows(rows) {
  const statuses = new Map(rows.map((row) => [row.id, { duplicate: null, transfer: null }]));
  findDuplicates(rows, statuses);
  findTransfers(rows, statuses);
  return statuses;
}
