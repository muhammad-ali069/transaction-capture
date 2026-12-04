const configGroups = new Map([
  ["account", "Accounts"], ["accounts", "Accounts"], ["expense category", "Expense Category"],
  ["income category", "Income Category"], ["other", "Others"], ["others", "Others"],
]);
const groupNames = [...new Set(configGroups.values())];
const layoutsByCode = new Map([["100", "payme"], ["102", "hsbc"], ["103", "octopus"], ["110", "hangseng-card"], ["113", "hsbc-card"]]);
export const layoutForAccount = (label) => layoutsByCode.get(label.split("_", 1)[0]);

function csvRecords(text) {
  const records = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"' && quoted && text[i + 1] === '"') {
      cell += '"';
      i++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && (char === "," || char === "\n")) {
      row.push(cell.trim());
      cell = "";
      if (char === "\n") {
        records.push(row);
        row = [];
      }
    } else if (quoted || char !== "\r") {
      cell += char;
    }
  }
  if (quoted) throw new Error("This CSV contains an unclosed quoted field.");
  row.push(cell.trim());
  records.push(row);
  return records.filter((fields) => fields.some(Boolean));
}

export function parseConfig(text) {
  const records = csvRecords(text);
  const header = records[0]?.map((field) => field.toLowerCase()) ?? [];
  const indexes = ["type", "code", "name"].map((field) => header.indexOf(field));
  if (indexes.every((index) => index >= 0)) return parseEntries(records.slice(1), indexes);
  const legacy = Object.fromEntries(groupNames.map((group) => {
    const record = records.find((fields) => fields[0] === group);
    return [group, [...new Set(record?.slice(1).filter(Boolean) ?? [])]];
  }));
  if (!legacy.Accounts.length) throw new Error("Choose a Config CSV with Type, Code, and Name columns, or upload your original Config CSV.");
  return legacy;
}

function parseEntries(entries, indexes) {
  const groups = Object.fromEntries(groupNames.map((name) => [name, new Map()]));
  for (const [index, entry] of entries.entries()) {
    const [type, inputCode, name] = indexes.map((column) => entry[column] ?? "");
    const group = configGroups.get(type.toLowerCase());
    if (!group || !inputCode || !name) throw new Error(`Config entry ${index + 1} needs a valid Type, Code, and Name.`);
    // A spreadsheet can turn expense code 00 into the number 0 on save.
    const code = group === "Expense Category" && /^\d$/.test(inputCode) ? inputCode.padStart(2, "0") : inputCode;
    const existing = groups[group].get(code);
    if (existing && existing !== name) throw new Error(`Code ${code} is used for two different names in ${group}.`);
    groups[group].set(code, name);
  }
  if (!groups.Accounts.size) throw new Error("Add at least one Account row to the Config CSV.");
  return Object.fromEntries(groupNames.map((group) =>
    [group, [...groups[group]].map(([code, name]) => `${code}_${name}`)]));
}

export const configLabels = (config) => [...new Set(Object.values(config).flat())];

const normalize = (value) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function classify(row, rules, labels) {
  const matches = rules.filter((rule) =>
    (!rule.account || rule.account === row.account) &&
    (!rule.direction || rule.direction === row.direction) &&
    (!rule.counterparty || normalize(rule.counterparty) === normalize(row.description_lines[0] || "")) &&
    (!rule.contains || normalize(row.description_lines.join(" ")).includes(normalize(rule.contains))));
  if (row.manual) return classifyAs(row, row.manual, labels, "manual");
  if (matches.length > 1) return { status: "conflict", matches: matches.map((rule) => rule.name) };
  if (matches.length === 1) return classifyAs(row, matches[0], labels, "rule");
  const transport = labels.includes("02_每日交通費") ? "02_每日交通費" : "01_Transport";
  if (row.kind === "traffic" && labels.includes(transport)) {
    return classifyAs(row, { item: "Traffic", other: transport }, labels, "automatic");
  }
  return { status: "unclassified" };
}

function classifyAs(row, choice, labels, status) {
  if (!choice.item || !labels.includes(choice.other) || choice.other === row.account || !row.direction) {
    return { status: "incomplete", ...(choice.name ? { name: choice.name } : {}) };
  }
  return {
    status, name: choice.name, item: choice.item, remarks: choice.remarks || "",
    from: row.direction === "out" ? row.account : choice.other,
    to: row.direction === "in" ? row.account : choice.other,
  };
}

export function previewRow(original) {
  if (!original.correction) return original;
  const correction = original.correction;
  const review = original.review.filter((flag) =>
    !(correction.dateConfirmed && ["date_missing", "dates_differ", "time_missing"].includes(flag)) &&
    !(correction.amountConfirmed && flag === "amount_needs_review") &&
    !(original.manual && flag === "description_missing"));
  if (!correction.date && !review.includes("date_missing")) review.push("date_missing");
  if (!correction.amountConfirmed && !review.includes("amount_needs_review")) review.push("amount_needs_review");
  return {
    ...original, review, date_candidate: correction.date, amount: correction.amount,
    direction: correction.direction, currency: correction.currency,
    timestamp: correction.date && original.timestamp ? correction.date + original.timestamp.slice(10) : null,
  };
}
