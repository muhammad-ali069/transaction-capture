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

function findDuplicates(rows, statuses, pinned) {
  // Prefer the better dated copy when the same row straddles the top of a screen.
  const ordered = [...rows].sort((a, b) =>
    Number(pinned.has(b.id)) - Number(pinned.has(a.id)) ||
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

export function transferKey(row, other) {
  return [row.id, other.id].sort().join(":");
}

function isCard(layout) {
  return layout === "hsbc-card" || layout === "hangseng-card";
}

function pointsToTransfer(debit, credit, choice) {
  return choice?.from === debit.account && choice.to === credit.account;
}

function transferRoute(debit, credit, classifications) {
  const from = layoutForAccount(debit.account);
  const to = layoutForAccount(credit.account);
  const outgoing = description(debit);
  const incoming = description(credit);
  if (from === "hsbc" && to === "payme" &&
      outgoing.includes("topaymehsbc") && incoming.startsWith("topuphsbc")) return true;
  if (isCard(from) && to === "octopus" && outgoing.includes("ocloctopus") &&
      /八達通卡有限公司|octopuscardslimited|octopustopup/.test(incoming)) return true;
  const debitRule = pointsToTransfer(debit, credit, classifications.get(debit.id));
  const creditRule = pointsToTransfer(debit, credit, classifications.get(credit.id));
  if (debitRule && creditRule) return true;
  return debitRule && from === "hsbc" && isCard(to) &&
    /^(?:fps)?paymentthankyou/.test(incoming);
}

function dateRank(debit, credit) {
  const left = Date.parse(debit.date_candidate);
  const right = Date.parse(credit.date_candidate);
  if (!Number.isFinite(left) && !Number.isFinite(right)) return null;
  if (!Number.isFinite(left) || !Number.isFinite(right)) return 3;
  const days = Math.abs(left - right) / 86400000;
  return days <= 2 ? days : null;
}

function findTransfers(rows, statuses, classifications, choices, ignored) {
  const eligible = rows.filter((row) => !ignored.has(row.id) && row.currency === "HKD" && Number(row.amount) > 0 &&
    !row.review?.includes("amount_needs_review") && row.decision !== "repeat" &&
    (!statuses.get(row.id).duplicate || row.decision === "keep"));
  const creditsByAmount = new Map();
  for (const credit of eligible.filter((row) => row.direction === "in")) {
    const amount = Number(credit.amount);
    if (!creditsByAmount.has(amount)) creditsByAmount.set(amount, []);
    creditsByAmount.get(amount).push(credit);
  }
  const pairs = [];
  for (const debit of eligible.filter((row) => row.direction === "out")) {
    for (const credit of creditsByAmount.get(Number(debit.amount)) ?? []) {
      if (debit.account === credit.account || !transferRoute(debit, credit, classifications)) continue;
      const rank = dateRank(debit, credit);
      if (rank !== null) pairs.push({ debit, credit, rank });
    }
  }
  function link({ debit, credit }) {
    statuses.get(debit.id).transfer = credit;
    statuses.get(credit.id).transfer = debit;
  }
  const unmatched = ({ debit, credit }) => !statuses.get(debit.id).transfer && !statuses.get(credit.id).transfer;
  for (const pair of pairs) {
    if (unmatched(pair) && choices.has(transferKey(pair.debit, pair.credit))) link(pair);
  }
  // Resolve mutually unique best matches first. A dated top-up can free
  // its equal-amount neighbour to match the only remaining undated row.
  let available = pairs.filter(unmatched);
  while (available.length) {
    const best = new Map();
    for (const pair of available) {
      for (const row of [pair.debit, pair.credit]) {
        const prior = best.get(row.id);
        if (!prior || pair.rank < prior.rank) best.set(row.id, { rank: pair.rank, count: 1 });
        else if (pair.rank === prior.rank) prior.count++;
      }
    }
    const wins = available.filter(({ debit, credit, rank }) =>
      [debit, credit].every((row) => best.get(row.id).rank === rank && best.get(row.id).count === 1));
    if (!wins.length) break;
    for (const pair of wins) link(pair);
    available = available.filter(unmatched);
  }
  for (const { debit, credit } of available) {
    statuses.get(debit.id).transferOptions.push(credit);
    statuses.get(credit.id).transferOptions.push(debit);
  }
}

export function reviewRows(rows, { classifications = new Map(), choices = new Map(), ignored = new Set() } = {}) {
  const statuses = new Map(rows.map((row) => [row.id, { duplicate: null, transfer: null, transferOptions: [] }]));
  const pinned = new Set([...choices.keys()].flatMap((key) => key.split(":")));
  findDuplicates(rows, statuses, pinned);
  findTransfers(rows, statuses, classifications, choices, ignored);
  return statuses;
}
