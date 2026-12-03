const format = "transaction-capture-rules";
const version = 1;
const groups = ["Accounts", "Expense Category", "Income Category", "Others"];
const fields = {
  id: 120, name: 80, account: 240, direction: 3, counterparty: 120,
  contains: 120, item: 120, remarks: 240, other: 240,
};

export function exportRuleBackup(settings) {
  return JSON.stringify({ format, version, config: settings.config, rules: settings.rules }, null, 2) + "\n";
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRule(entry, number) {
  if (!record(entry)) throw new Error(`Rule ${number} is not a valid rule.`);
  const clean = {};
  for (const [key, limit] of Object.entries(fields)) {
    const value = entry[key];
    if (typeof value !== "string" || (key !== "account" && key !== "other" && value.length > limit)) {
      throw new Error(`Rule ${number} has an invalid ${key} field.`);
    }
    clean[key] = value.trim();
  }
  const isCondition = (text) => !text || /[\p{L}\p{N}]/u.test(text);
  if (!clean.id || !clean.name || !clean.item || !clean.other ||
      !["", "in", "out"].includes(clean.direction) ||
      !(clean.account || clean.direction || clean.counterparty || clean.contains) ||
      !isCondition(clean.counterparty) || !isCondition(clean.contains) ||
      clean.account === clean.other) {
    throw new Error(`Rule ${number} is missing a valid condition or result.`);
  }
  return clean;
}

function identity(rule) {
  return JSON.stringify([rule.account, rule.direction, rule.counterparty,
    rule.contains, rule.item, rule.remarks, rule.other]);
}

export function importRuleBackup(text, current) {
  let backup;
  try {
    backup = JSON.parse(text);
  } catch {
    throw new Error("This file is not valid JSON. Choose a rules backup exported by Transaction Capture.");
  }
  if (!record(backup) || backup.format !== format || backup.version !== version ||
      !record(backup.config) || !Array.isArray(backup.rules)) {
    throw new Error("Choose a supported Transaction Capture rules backup.");
  }

  const config = {};
  let addedLabels = 0;
  for (const group of groups) {
    const values = backup.config[group];
    if (!Array.isArray(values) || values.some((label) => typeof label !== "string" || !label.trim())) {
      throw new Error(`The backup has an invalid ${group} list.`);
    }
    const existing = current.config[group] ?? [];
    const combined = [...new Set([...existing, ...values.map((label) => label.trim())])];
    addedLabels += combined.length - existing.length;
    config[group] = combined;
  }

  const rules = [...current.rules];
  const byId = new Set(rules.map((rule) => rule.id));
  const signatures = new Set(rules.map(identity));
  let skippedRules = 0;
  for (const [index, entry] of backup.rules.entries()) {
    const rule = readRule(entry, index + 1);
    const signature = identity(rule);
    if (byId.has(rule.id) || signatures.has(signature)) {
      skippedRules++;
      continue;
    }
    rules.push(rule);
    byId.add(rule.id);
    signatures.add(signature);
  }
  return {
    settings: { config, rules }, addedRules: rules.length - current.rules.length, addedLabels, skippedRules,
  };
}
