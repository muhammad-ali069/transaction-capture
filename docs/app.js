import { reviewRows, transferKey } from "./review.js";
import { extractScreenshot } from "./ocr.js";
import { classify, configLabels, layoutForAccount, parseConfig, previewRow } from "./classification.js";
import { defaultConfig } from "./default-config.js";
import { clipboardRows, csvRows, combineTransferRow, exportDisposition, transferClassification } from "./spreadsheet.js";
import { exportRuleBackup, importRuleBackup } from "./rule-backup.js";
import { buildExportRows, identifyCardFees } from "./export-grouping.js";

const byId = (id) => document.getElementById(id);
const account = byId("account");
const input = byId("screenshots");
const processButton = byId("process");
const uploadStatus = byId("upload-status");
const uploadErrors = byId("upload-errors");
const filters = byId("filters");
const currency = new Intl.NumberFormat("en-HK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
let rows = [];
const removalHistory = [];
let nextImage = 1;
let processing = false;
let filter = "all";
const transferChoices = new Map();
const ignoredTransfers = new Set();
const separateFees = new Set();
let exportRows = [];
const config = byId("config");
const storageKey = "transaction-capture-settings-v1";
let settings = { config: defaultConfig, rules: [] };
try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (Array.isArray(saved?.config?.Accounts) && Array.isArray(saved.rules)) {
    settings = saved;
    const layouts = new Set(settings.config.Accounts.map(layoutForAccount));
    const newAccounts = defaultConfig.Accounts.filter((label) =>
      ["octopus", "hangseng-card", "hsbc-card"].includes(layoutForAccount(label)) && !layouts.has(layoutForAccount(label)));
    settings.config.Accounts.push(...newAccounts);
  }
} catch { /* Continue with defaults if browser storage is unavailable. */ }
let editingRow = null;
let editingClassification = null;
let editingRule = null;

function saveSettings() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function refreshForm() {
  const count = input.files.length;
  byId("file-text").textContent = count ? `${count} screenshot${count === 1 ? "" : "s"} selected` : "Choose screenshots";
  account.disabled = processing;
  input.disabled = processing;
  config.disabled = processing;
  processButton.disabled = processing || !account.value || !count;
  byId("clear").disabled = processing;
  byId("copy-rows").disabled = processing || !exportRows.length;
  byId("download-csv").disabled = processing || !exportRows.length;
}

function displayAccounts(labels) {
  const selected = account.value;
  account.replaceChildren(new Option("Choose an account", ""));
  const available = node("optgroup");
  available.label = "Supported screenshot layouts";
  const others = node("optgroup");
  others.label = "Other accounts in Config";
  for (const label of labels) {
    const option = new Option(label, label);
    option.disabled = !layoutForAccount(label);
    (option.disabled ? others : available).append(option);
  }
  if (available.children.length) account.append(available);
  if (others.children.length) account.append(others);
  if (labels.includes(selected) && layoutForAccount(selected)) account.value = selected;
  refreshForm();
}


config.addEventListener("change", async () => {
  const file = config.files[0];
  if (!file) return;
  try {
    if (file.size > 1024 * 1024) throw new Error("Choose a Config CSV under 1 MB.");
    const parsed = parseConfig(await file.text());
    if (!parsed.Accounts.some(layoutForAccount)) throw new Error("Include a supported account code (100, 102, 103, 110, or 113) for screenshot uploads.");
    settings.config = parsed;
    displayAccounts(parsed.Accounts);
    uploadStatus.textContent = saveSettings() ? "Config saved in this browser." : "Config loaded for this tab only.";
    render();
  } catch (error) {
    uploadStatus.textContent = error.message;
  } finally {
    config.value = "";
  }
});

function addBadge(container, label, tone) {
  container.append(node("span", label, `pill ${tone || ""}`));
}

function rowActions(cell, row) {
  const actions = node("div", null, "row-actions");
  const options = row.decision ? [["Undo", null]] : [["Keep both", "keep"], ["Mark as repeat", "repeat"]];
  for (const [label, value] of options) {
    const button = node("button", label);
    button.type = "button";
    button.addEventListener("click", () => {
      rows.find((original) => original.id === row.id).decision = value;
      render();
    });
    actions.append(button);
  }
  cell.append(actions);
}

function renderRow(row, status, classification, choice, feePair) {
  const tr = node("tr");
  tr.setAttribute("role", "row");
  tr.dataset.rowId = row.id;
  const date = node("td", row.date_candidate || row.suggested_date || "—", "date");
  if (row.timestamp) date.append(node("div", row.timestamp.slice(11), "detail"));
  const details = node("td", null, "transaction-detail");
  details.append(node("strong", row.description_lines[0] || "Unclear description"));
  if (row.description_lines.length > 1) {
    details.append(node("div", row.description_lines.slice(1).join(" "), "detail"));
  }
  details.append(node("div", `${row.account} · ${row.filename}`, "source"));
  const coding = node("td", null, "coding");
  if (classification.item) {
    coding.append(node("strong", classification.item));
    coding.append(node("div", `${classification.from} → ${classification.to}`, "row-note"));
    if (classification.remarks) coding.append(node("div", classification.remarks, "row-note"));
    if (classification.name) coding.append(node("div", `Rule: ${classification.name}`, "source"));
  } else {
    addBadge(coding, classification.status === "conflict" ? "Rules conflict" :
      classification.status === "incomplete" ? "Check classification" : "Unclassified", "attention");
    if (classification.matches) coding.append(node("div", classification.matches.join(", "), "row-note"));
  }
  const sign = row.direction === "in" ? "+" : row.direction === "out" ? "−" : "";
  const amount = node("td", row.amount ? `${sign} HKD ${currency.format(Number(row.amount))}` : "—",
    `money ${row.direction === "in" ? "credit" : ""}`);
  const review = node("td", null, "transaction-review");
  for (const [flag, label] of [
    ["date_missing", row.suggested_date ? "Confirm suggested date" : "Date missing"], ["dates_differ", "Dates differ"], ["time_missing", "Time obscured"],
    ["amount_needs_review", "Check amount"], ["description_missing", "Description missing"],
  ]) {
    if (row.review.includes(flag)) addBadge(review, label, "attention");
  }
  if (row.review.includes("dates_differ")) {
    review.append(node("div", `Screen date ${row.heading_date}`, "row-note"));
  }
  if (row.decision || status.duplicate) {
    if (row.decision === "repeat") addBadge(review, "Marked as repeat");
    else if (row.decision === "keep") addBadge(review, "Keeping both");
    else addBadge(review, "Possible repeat", "attention");
    if (status.duplicate) {
      const { reason, row: match } = status.duplicate;
      review.append(node("div", `${reason} · ${match.filename}`, "row-note"));
    }
    rowActions(review, row);
  }
  if (status.transfer) {
    const counterpart = status.transfer;
    const debit = row.direction === "out" ? row : counterpart;
    const credit = row.direction === "in" ? row : counterpart;
    const transferLabel = choice === "separate" ? "Kept separate" :
      choice === "once" ? "Combined transfer" : "Possible transfer";
    addBadge(review, transferLabel, "transfer");
    review.append(node("div", `${debit.account} → ${credit.account}`, "row-note"));
    review.append(node("div", `Other entry · ${transferEvidence(counterpart)}`, "row-note"));
    if (choice !== "separate" && debit.date_candidate !== credit.date_candidate) {
      review.append(node("div", `Transfer date ${debit.date_candidate || credit.date_candidate}`, "row-note"));
    }
    const actions = node("div", null, "row-actions");
    if (choice) {
      actions.append(transferButton("Undo transfer decision", row, counterpart, null));
    } else {
      actions.append(
        transferButton("Combine into one record", row, counterpart, "once"),
        transferButton("Keep as separate transactions", row, counterpart, "separate"),
      );
    }
    review.append(actions);
  } else if (status.transferOptions.length) {
    addBadge(review, "Multiple possible matches", "attention");
    const actions = node("div", null, "row-actions transfer-options");
    for (const other of status.transferOptions) {
      const label = `Combine with ${other.account} · ${transferEvidence(other)}`;
      actions.append(transferButton(label, row, other, "once"));
    }
    actions.append(transferMatchToggle(row, false));
    review.append(actions);
  } else if (ignoredTransfers.has(row.id)) {
    addBadge(review, "Kept separate");
    const actions = node("div", null, "row-actions");
    actions.append(transferMatchToggle(row, true));
    review.append(actions);
  }
  if (feePair || separateFees.has(row.id)) {
    const separate = separateFees.has(row.id);
    const isFee = feePair?.fee.id === row.id;
    addBadge(review, separate ? "Fee kept separate" : isFee ? "Fee matched to purchase" : "Includes matched fee", "transfer");
    if (feePair && !isFee) review.append(node("div", `HKD ${currency.format(Number(feePair.fee.amount))} fee`, "row-note"));
    const feeActions = node("div", null, "row-actions");
    const change = node("button", separate ? "Check fee match again" : "Keep fee separate");
    change.type = "button";
    change.addEventListener("click", () => {
      if (separate) separateFees.delete(row.id);
      else separateFees.add(feePair.fee.id);
      render();
    });
    feeActions.append(change);
    review.append(feeActions);
  }
  const actions = node("div", null, "row-actions");
  const edit = node("button", "Edit row");
  edit.type = "button";
  edit.dataset.action = "edit";
  edit.addEventListener("click", () => openRow(row, classification));
  const combined = choice === "once";
  const remove = node("button", combined ? "Remove transfer" : "Remove row");
  remove.type = "button";
  remove.dataset.action = "remove";
  remove.addEventListener("click", () => removeRows(row.id, combined ? status.transfer.id : null));
  actions.append(edit, remove);
  review.append(actions);
  for (const cell of [date, details, amount, coding, review]) {
    cell.setAttribute("role", "cell");
    tr.append(cell);
  }
  return tr;
}

function todayEvidence(row) {
  const heading = row.prior_date ? `Today (after ${row.prior_date})` : "Today";
  return row.suggested_date ? `${heading} · Device date ${row.suggested_date}` : heading;
}

function transferEvidence(row) {
  const date = row.timestamp?.replace("T", " ") || row.date_candidate ||
    (row.relative_date === "today" ? todayEvidence(row) : "Date obscured");
  return [date, row.description_lines[0], row.filename].filter(Boolean).join(" · ");
}

function transferMatchToggle(row, checkAgain) {
  const button = node("button", checkAgain ? "Check for transfers again" : "Keep this transaction separate");
  button.type = "button";
  button.addEventListener("click", () => {
    if (checkAgain) ignoredTransfers.delete(row.id);
    else ignoredTransfers.add(row.id);
    refreshTransferReview(row.id);
  });
  return button;
}

function transferButton(label, row, other, choice) {
  const button = node("button", label, choice === "once" ? "transfer-combine" : "");
  button.type = "button";
  button.addEventListener("click", () => {
    const key = transferKey(row, other);
    if (choice) transferChoices.set(key, choice);
    else transferChoices.delete(key);
    refreshTransferReview(row.direction === "out" ? row.id : other.id);
  });
  return button;
}

function refreshTransferReview(rowId) {
  render();
  const target = [...byId("rows").children].find((element) => element.dataset.rowId === rowId);
  const action = target?.querySelector('[data-action="edit"]');
  (action || filters.querySelector('[aria-pressed="true"]'))?.focus({ preventScroll: true });
}

function removeRows(rowId, counterpartId) {
  const batch = [];
  rows = rows.filter((row, index) => {
    if (row.id !== rowId && row.id !== counterpartId) return true;
    batch.push({ row, index });
    return false;
  });
  if (!batch.length) return;
  removalHistory.push(batch);
  render();
  byId("undo-removal").focus();
}

byId("undo-removal").addEventListener("click", () => {
  const batch = removalHistory.pop();
  if (!batch) return;
  for (const { row, index } of batch) rows.splice(index, 0, row);
  render();
  const restored = [...byId("rows").children].find((element) =>
    batch.some(({ row }) => row.id === element.dataset.rowId));
  const edit = restored?.querySelector('[data-action="edit"]');
  (edit || byId("review-title")).focus();
});

function render() {
  byId("open-rules").textContent = `Rules (${settings.rules.length})`;
  const effective = rows.map(previewRow);
  const labels = configLabels(settings.config);
  const original = new Map(effective.map((row) => [row.id, classify(row, settings.rules, labels)]));
  const decisions = reviewRows(effective, { classifications: original, choices: transferChoices, ignored: ignoredTransfers });
  const choices = new Map();
  const combined = new Map();
  const classifications = new Map();
  const dispositions = new Map();
  const feePairs = identifyCardFees(effective, decisions, separateFees);
  for (const row of effective) {
    const status = decisions.get(row.id);
    const choice = status.transfer && transferChoices.get(transferKey(row, status.transfer));
    const originalClass = original.get(row.id);
    const primary = choice === "once" && row.direction === "out";
    const classification = primary ? transferClassification(row, status.transfer, originalClass, labels) : originalClass;
    const finalRow = primary ? combineTransferRow(row, status.transfer) : row;
    if (primary) combined.set(row.id, finalRow);
    const disposition = exportDisposition(finalRow, status, classification, choice);
    choices.set(row.id, choice);
    classifications.set(row.id, classification);
    dispositions.set(row.id, disposition);
  }
  for (const { fee, purchase } of feePairs.values()) {
    dispositions.set(fee.id, dispositions.get(purchase.id) === "ready" ? "excluded" : "review");
  }
  const ready = effective.filter((row) => dispositions.get(row.id) === "ready");
  exportRows = buildExportRows(ready.map((row) => ({
    row: combined.get(row.id) ?? row, classification: classifications.get(row.id),
  })), feePairs);
  const needsReview = (row) => dispositions.get(row.id) === "review";
  const duplicate = (row) => Boolean(decisions.get(row.id).duplicate || row.decision);
  const transfer = (row) => decisions.get(row.id).transfer || decisions.get(row.id).transferOptions.length;
  const visible = effective.filter((row) => {
    const status = decisions.get(row.id);
    if (row.direction === "in" && choices.get(row.id) === "once") return false;
    return {
      all: true, review: needsReview(row), duplicates: duplicate(row),
      transfers: Boolean(ignoredTransfers.has(row.id) || status.transferOptions.length ||
        (status.transfer && row.direction === "out")),
      ready: dispositions.get(row.id) === "ready",
    }[filter];
  });
  byId("counts").textContent = rows.length ?
    `${rows.length} extracted · ${effective.filter(needsReview).length} need review · ${effective.filter((row) => row.direction === "out" && transfer(row) && !choices.get(row.id)).length} possible transfers` :
    removalHistory.length ? "No rows left in review." : "No screenshots processed yet.";
  byId("export-section").hidden = !rows.length;
  const remaining = effective.filter(needsReview).length;
  const excluded = rows.length - remaining - ready.length;
  const readyText = exportRows.length === ready.length ? `${exportRows.length} ready` :
    `${exportRows.length} export rows from ${ready.length} ready transactions`;
  byId("export-summary").textContent = `${readyText} · ${remaining} need review · ${excluded} excluded`;
  byId("copy-rows").disabled = !exportRows.length || processing;
  byId("download-csv").disabled = !exportRows.length || processing;
  byId("export-status").textContent = "";
  const lastRemoval = removalHistory.at(-1);
  byId("removal-notice").hidden = !lastRemoval;
  byId("removal-status").textContent = lastRemoval ? (lastRemoval.length > 1 ? "Transfer removed." : "Row removed.") : "";
  byId("clear").hidden = !rows.length && !lastRemoval;
  filters.hidden = !rows.length;
  byId("table-scroll").hidden = !visible.length;
  const empty = byId("empty");
  empty.hidden = Boolean(visible.length);
  empty.querySelector("p").textContent = rows.length ? "No rows match this filter" :
    lastRemoval ? "All rows removed" : "Transactions will appear here";
  empty.querySelector("span:last-child").hidden = Boolean(rows.length || lastRemoval);
  byId("rows").replaceChildren(...visible.map((row) => renderRow(combined.get(row.id) ?? row, decisions.get(row.id),
      classifications.get(row.id), choices.get(row.id), feePairs.get(row.id))));
}

function localDate(now) {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

async function upload(file, sourceAccount, imageId, deviceDate) {
  const extracted = await extractScreenshot(file, layoutForAccount(sourceAccount));
  if (!extracted.length) throw new Error("No transaction rows found. Check the selected account and screenshot.");
  return extracted.map((row, index) => ({
    ...row, account: sourceAccount, filename: file.name, imageId, id: `${imageId}-${index}`, decision: null,
    suggested_date: row.relative_date === "today" ? deviceDate : null,
  }));
}

byId("upload-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (processing || !account.value || !input.files.length) return;
  const files = Array.from(input.files);
  const sourceAccount = account.value;
  const deviceDate = localDate(new Date());
  const failures = [];
  let added = 0;
  processing = true;
  uploadErrors.hidden = true;
  uploadErrors.replaceChildren();
  refreshForm();
  try {
    for (const [index, file] of files.entries()) {
      uploadStatus.textContent = `Processing screenshot ${index + 1} of ${files.length}…`;
      try {
        const result = await upload(file, sourceAccount, nextImage++, deviceDate);
        rows.push(...result);
        added += result.length;
        render();
      } catch (error) {
        failures.push(`${file.name} · ${error.message || "This file could not be processed."}`);
      }
    }
  } finally {
    input.value = "";
    processing = false;
    uploadStatus.textContent = `Added ${added} row${added === 1 ? "" : "s"}${failures.length ? ` · ${failures.length} file${failures.length === 1 ? "" : "s"} need attention` : ""}.`;
    uploadErrors.replaceChildren(...failures.map((failure) => node("li", failure)));
    uploadErrors.hidden = !failures.length;
    refreshForm();
    if (added && !failures.length && window.matchMedia("(max-width: 880px)").matches) {
      const heading = byId("review-title");
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: "start" });
    }
  }
});

for (const button of filters.querySelectorAll("button")) {
  button.addEventListener("click", () => {
    filter = button.dataset.filter;
    for (const other of filters.querySelectorAll("button")) other.setAttribute("aria-pressed", String(other === button));
    render();
  });
}
byId("clear").addEventListener("click", () => {
  rows = [];
  removalHistory.length = 0;
  transferChoices.clear();
  ignoredTransfers.clear();
  separateFees.clear();
  filter = "all";
  for (const button of filters.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.filter === "all"));
  uploadStatus.textContent = "";
  uploadErrors.replaceChildren();
  uploadErrors.hidden = true;
  render();
});
account.addEventListener("change", refreshForm);
input.addEventListener("change", refreshForm);
displayAccounts(settings.config.Accounts);
render();

function optionsFor(select, groups, selected, placeholder, excluded) {
  select.replaceChildren(new Option(placeholder, ""));
  const seen = new Set();
  for (const [name, labels] of Object.entries(groups)) {
    const group = node("optgroup");
    group.label = name;
    for (const label of labels) {
      if (label === excluded || seen.has(label)) continue;
      seen.add(label);
      group.append(new Option(label, label));
    }
    if (group.children.length) select.append(group);
  }
  select.value = seen.has(selected) ? selected : "";
}

function openRow(row, classification) {
  editingRow = rows.find((original) => original.id === row.id);
  editingClassification = classification.item ? { item: classification.item, other: row.direction === "out" ? classification.to : classification.from, remarks: classification.remarks } : null;
  const original = editingRow;
  byId("row-source-text").textContent = `${row.account} · ${row.description_lines.join(" · ") || "Unclear description"}`;
  byId("row-evidence").textContent = original.relative_date === "today" ? `Screen date ${todayEvidence(original)}` :
    original.heading_date || original.detail_date ?
    `Screen date ${original.heading_date || "—"} · Transaction date ${original.detail_date || "—"}` : "";
  byId("row-date").value = row.date_candidate || row.suggested_date || "";
  byId("row-amount").value = row.currency === "HKD" ? row.amount || "" : "";
  byId("row-direction").value = row.direction || "";
  byId("row-item").value = original.manual?.item || classification.item || "";
  byId("row-remarks").value = original.manual?.remarks || classification.remarks || "";
  byId("row-quick-check").checked = Boolean(original.quickCheck);
  const other = original.manual?.other || (row.direction === "out" ? classification.to : classification.from);
  optionsFor(byId("row-other"), settings.config, other, "Choose account or category", row.account);
  byId("row-error").textContent = "";
  byId("reset-row").hidden = !original.correction;
  byId("row-editor").showModal();
}

byId("row-edit-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!editingRow) return;
  const date = byId("row-date").value || null;
  const amountField = byId("row-amount").value;
  const direction = byId("row-direction").value || null;
  const item = byId("row-item").value.trim();
  const other = byId("row-other").value;
  const remarks = byId("row-remarks").value.trim();
  if ((item || other || remarks) && !(item && other && direction)) {
    byId("row-error").textContent = "To classify this row, fill in the item, direction, and other account or category.";
    return;
  }
  const amount = amountField ? Number(amountField).toFixed(2) : null;
  editingRow.quickCheck = byId("row-quick-check").checked;
  editingRow.correction = {
    date, amount, direction, currency: amount ? "HKD" : null,
    dateConfirmed: Boolean(date), amountConfirmed: Boolean(amount && direction),
  };
  const matchesExistingRule = editingClassification && editingClassification.item === item &&
    editingClassification.other === other && editingClassification.remarks === remarks;
  editingRow.manual = item && other && (editingRow.manual || !matchesExistingRule) ? { item, other, remarks } : null;
  closeRowEditor();
});

function closeRowEditor() {
  const rowId = editingRow.id;
  byId("row-editor").close();
  render();
  const edited = [...byId("rows").children].find((row) => row.dataset.rowId === rowId);
  const target = edited?.querySelector('[data-action="edit"]') || filters.querySelector('[aria-pressed="true"]');
  target?.focus({ preventScroll: true });
}

byId("reset-row").addEventListener("click", () => {
  if (!editingRow) return;
  delete editingRow.correction;
  delete editingRow.manual;
  delete editingRow.quickCheck;
  closeRowEditor();
});
byId("rule-from-row").addEventListener("click", () => {
  if (!editingRow) return;
  const row = editingRow;
  const draft = {
    account: row.account, direction: byId("row-direction").value,
    counterparty: row.description_lines[0] || "", item: byId("row-item").value,
    other: byId("row-other").value, remarks: byId("row-remarks").value,
  };
  byId("row-editor").close();
  openRules(draft);
});

function renderRuleList() {
  const list = byId("rule-list");
  list.replaceChildren();
  byId("export-rules").disabled = !settings.rules.length;
  if (!settings.rules.length) list.append(node("li", "No rules saved yet."));
  for (const rule of settings.rules) {
    const item = node("li");
    const text = node("div");
    text.append(node("strong", rule.name));
    const direction = rule.direction === "in" ? "Money in" : rule.direction === "out" ? "Money out" : "";
    text.append(node("div", [rule.account, direction, rule.counterparty, rule.contains, rule.other].filter(Boolean).join(" · "), "row-note"));
    const edit = node("button", "Edit", "quiet");
    edit.type = "button";
    edit.addEventListener("click", () => populateRule(rule));
    item.append(text, edit);
    list.append(item);
  }
}

function populateRule(rule = {}) {
  editingRule = rule.id || null;
  for (const field of ["name", "direction", "counterparty", "contains", "item", "remarks"]) byId(`rule-${field}`).value = rule[field] || "";
  optionsFor(byId("rule-account"), { Accounts: settings.config.Accounts.filter(layoutForAccount) }, rule.account, "Any source account");
  optionsFor(byId("rule-other"), settings.config, rule.other, "Choose account or category");
  byId("delete-rule").hidden = !editingRule;
  byId("rule-error").textContent = "";
}

function openRules(draft) {
  renderRuleList();
  byId("backup-status").textContent = "";
  populateRule(draft);
  byId("rules-dialog").showModal();
}
byId("open-rules").addEventListener("click", () => openRules());
byId("new-rule").addEventListener("click", () => populateRule());
byId("rule-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const rule = Object.fromEntries(["name", "direction", "counterparty", "contains", "item", "remarks", "account", "other"]
    .map((field) => [field, byId(`rule-${field}`).value.trim()]));
  if (!rule.name || !rule.item || !rule.other) {
    byId("rule-error").textContent = "Enter a rule name, item name, and other account or category.";
    return;
  }
  const hasText = (value) => /[\p{L}\p{N}]/u.test(value);
  if ((rule.counterparty && !hasText(rule.counterparty)) || (rule.contains && !hasText(rule.contains)) ||
      !(rule.account || rule.direction || rule.counterparty || rule.contains)) {
    byId("rule-error").textContent = "Choose at least one match condition. Text conditions need a letter or number.";
    return;
  }
  if (rule.account && rule.account === rule.other) {
    byId("rule-error").textContent = "Choose a different account or category for the other side.";
    return;
  }
  rule.id = editingRule || crypto.randomUUID();
  settings.rules = editingRule ? settings.rules.map((previous) => previous.id === rule.id ? rule : previous) : [...settings.rules, rule];
  const saved = saveSettings();
  renderRuleList();
  populateRule(rule);
  render();
  byId("rule-error").textContent = saved ? "Rule saved." : "Rule applies in this tab. Browser storage is unavailable.";
});
byId("delete-rule").addEventListener("click", () => {
  if (!editingRule) return;
  settings.rules = settings.rules.filter((rule) => rule.id !== editingRule);
  const saved = saveSettings();
  renderRuleList();
  populateRule();
  render();
  byId("rule-error").textContent = saved ? "Rule deleted." : "Rule cleared in this tab. Browser storage could not be updated.";
});
for (const button of document.querySelectorAll("[data-close-dialog]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}

byId("copy-rows").addEventListener("click", async () => {
  if (processing || !exportRows.length) return;
  const count = exportRows.length;
  const content = clipboardRows(exportRows);
  try {
    await navigator.clipboard.writeText(content);
    byId("export-status").textContent = `Copied ${count} row${count === 1 ? "" : "s"}. Paste into the first empty cell in column A.`;
  } catch {
    byId("copy-text").value = content;
    byId("copy-dialog").showModal();
    byId("copy-text").focus();
    byId("copy-text").select();
  }
});

function downloadText(text, filename, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = node("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId("download-csv").addEventListener("click", () => {
  if (processing || !exportRows.length) return;
  downloadText(csvRows(exportRows), "transactions.csv", "text/csv;charset=utf-8");
  byId("export-status").textContent = "CSV prepared with column headers.";
});

byId("export-rules").addEventListener("click", () => {
  if (!settings.rules.length) return;
  downloadText(exportRuleBackup(settings), "transaction-capture-rules.json", "application/json;charset=utf-8");
  byId("backup-status").textContent = "Rules and Config labels are ready to download.";
});

const rulesImport = byId("import-rules");
rulesImport.addEventListener("change", async () => {
  const file = rulesImport.files[0];
  if (!file) return;
  const status = byId("backup-status");
  rulesImport.disabled = true;
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error("Choose a rules backup under 2 MB.");
    const result = importRuleBackup(await file.text(), settings);
    settings = result.settings;
    const saved = saveSettings();
    displayAccounts(settings.config.Accounts);
    renderRuleList();
    populateRule(settings.rules.find((rule) => rule.id === editingRule));
    render();
    const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    const imported = `Imported ${plural(result.addedRules, "rule")} and ${plural(result.addedLabels, "Config label")}.`;
    const skipped = result.skippedRules ? ` Kept ${plural(result.skippedRules, "existing rule")} instead of importing another copy.` : "";
    status.textContent = imported + skipped + (saved ? "" : " Browser storage is unavailable, so changes apply to this tab only.");
  } catch (error) {
    status.textContent = error.message;
  } finally {
    rulesImport.value = "";
    rulesImport.disabled = false;
  }
});

function showCurrentPage() {
  const showingAbout = window.location.hash === "#about";
  byId("transactions").hidden = showingAbout;
  byId("about").hidden = !showingAbout;
  byId("transactions-link").removeAttribute("aria-current");
  byId("about-link").removeAttribute("aria-current");
  byId(showingAbout ? "about-link" : "transactions-link").setAttribute("aria-current", "page");
}

window.addEventListener("hashchange", showCurrentPage);
showCurrentPage();
