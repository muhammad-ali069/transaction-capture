const relative = (path) => new URL(path, import.meta.url).href;
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const monthPattern = months.join("|");
const headingPattern = new RegExp(`^(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)[,.]?\\s+)?(\\d{1,2})\\s+(${monthPattern})\\s+(20\\d{2})$`, "i");
const detailPattern = new RegExp(`(?<!\\w)([0-9O]{1,2})(${monthPattern})(\\d{2})?(?!\\w)`, "gi");
const amountPattern = /^(?<prefix>HKD)?(?<number>\d{1,3}(?:,\d{3})+\.\d{2}|\d+\.\d{2})(?<suffix>HKD)?$/;
const todayHeading = /^Today$/i;
const headingsToIgnore = new Set(["account information", "latest transactions", "transactions", "all", "search", "money in", "money out", "all fps"]);
const workers = new Map();

function workerFor(language) {
  if (!workers.has(language)) {
    const task = window.Tesseract.createWorker(language, 1, {
      workerPath: relative("./ocr/worker.min.js"),
      corePath: relative("./ocr/tesseract-core-lstm.wasm.js"),
      langPath: relative("./ocr/lang"),
      workerBlobURL: false,
      cacheMethod: "none",
    });
    workers.set(language, task);
    task.catch(() => workers.delete(language));
  }
  return workers.get(language);
}

function joinWords(words) {
  return words.map((word) => word.text).join(" ").replace(/(?<=[\u3400-\u9fff]) (?=[\u3400-\u9fff])/g, "");
}

function readLines(tsv, bodyStart) {
  const groups = new Map();
  for (const record of tsv.trim().split("\n")) {
    const [level, , block, paragraph, line, , left, top, , height, , ...fields] = record.split("\t");
    const text = fields.join("\t").trim();
    if (level !== "5" || !text) continue;
    const key = [block, paragraph, line].join("/");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ left: Number(left), top: Number(top), height: Number(height), text });
  }
  return Array.from(groups.values(), (words) => {
    words.sort((left, right) => left.left - right.left);
    const top = Math.min(...words.map((word) => word.top));
    const bottom = Math.max(...words.map((word) => word.top + word.height));
    return { left: words[0].left, text: joinWords(words), body: joinWords(words.filter((word) => word.left >= bodyStart)), center: (top + bottom) / 2 };
  }).sort((left, right) => left.center - right.center);
}

function dateValue(day, month, year) {
  const index = months.indexOf(month.toUpperCase());
  const value = new Date(Date.UTC(year, index, Number(day)));
  return value.getUTCMonth() === index && value.getUTCDate() === Number(day) ? value : null;
}

function transactionDate(description, heading) {
  const matches = [...description.matchAll(detailPattern)];
  if (matches.length !== 1) return null;
  const [, day, month, year] = matches[0];
  const cleanDay = day.toUpperCase().replaceAll("O", "0");
  if (year) return dateValue(cleanDay, month, 2000 + Number(year));
  if (!heading) return null;
  const headingYear = heading.getUTCFullYear();
  const candidates = [headingYear - 1, headingYear, headingYear + 1].map((candidate) => dateValue(cleanDay, month, candidate)).filter(Boolean);
  candidates.sort((a, b) => Math.abs(a - heading) - Math.abs(b - heading));
  return candidates[0] && Math.abs(candidates[0] - heading) <= 7 * 86400000 ? candidates[0] : null;
}

function parseAmount(text) {
  const compact = text.normalize("NFKC").replace(/\s+/g, "").toUpperCase().replace(/[−–]/g, "-");
  const sign = /^[+-]/.test(compact) ? compact[0] : null;
  const match = amountPattern.exec(sign ? compact.slice(1) : compact);
  if (match) return { sign, match };
  const suffix = /([+-])([^+-]+)$/.exec(compact);
  const candidate = suffix && amountPattern.exec(suffix[2]);
  if (candidate && (candidate.groups.prefix || candidate.groups.suffix)) return { sign: suffix[1], match: candidate };
  return { sign: null, match: null };
}

const iso = (value) => value?.toISOString().slice(0, 10) ?? null;

export function parseScreenshot(labelsTsv, amountsTsv, layout, width, height) {
  if (layout === "octopus") return parseOctopus(labelsTsv, amountsTsv, width);
  if (layout === "hangseng-card") return parseHangSeng(labelsTsv, width);
  const headings = [];
  const descriptions = [];
  for (const line of readLines(labelsTsv, Math.round(width * 0.145))) {
    const heading = headingPattern.exec(line.text);
    if (heading) headings.push({ center: line.center, value: dateValue(heading[1], heading[2], Number(heading[3])) });
    else if (line.left < width * 0.1 && todayHeading.test(line.text)) {
      headings.push({ center: line.center, value: null, today: true });
    } else if (line.body && !headingsToIgnore.has(line.text.toLowerCase())) descriptions.push(line);
  }
  const amountRows = readLines(amountsTsv, 0).map((line) => ({ ...line, ...parseAmount(line.text) })).filter((line) => line.match || /HKD/i.test(line.text));
  return amountRows.map((line, index) => {
    const above = headings.findLast((heading) => heading.center < line.center);
    const below = headings.find((heading) => heading.center > line.center);
    const previous = amountRows[index - 1]?.center ?? 0;
    const following = amountRows[index + 1]?.center ?? height;
    const start = Math.max(above?.center ?? 0, (previous + line.center) / 2, line.center - width * 0.052);
    const finish = Math.min(below?.center ?? height, (following + line.center) / 2, line.center + width * (layout === "payme" ? 0.108 : 0.055));
    const parts = descriptions.filter((label) => start < label.center && label.center < finish).map((label) => label.body);
    const detail = layout === "hsbc" ? transactionDate(parts.join(" "), above?.value) : null;
    const currency = line.match && (line.match.groups.prefix || line.match.groups.suffix) ? "HKD" : null;
    const amount = line.match?.groups.number.replaceAll(",", "") ?? null;
    const review = [];
    if (!(detail || above?.value)) review.push("date_missing");
    if (detail && above?.value && iso(detail) !== iso(above.value)) review.push("dates_differ");
    if (!currency || !line.sign || !amount) review.push("amount_needs_review");
    if (!parts.length) review.push("description_missing");
    return {
      date_candidate: iso(detail ?? above?.value),
      ...(above?.today && !detail ? { relative_date: "today", prior_date: iso(below?.value) } : {}),
      heading_date: iso(above?.value),
      detail_date: iso(detail),
      description_lines: parts,
      direction: line.sign === "+" ? "in" : line.sign === "-" ? "out" : null,
      amount, currency, review,
    };
  });
}

function makeCrop(image, left, right) {
  const canvas = document.createElement("canvas");
  canvas.width = right - left;
  canvas.height = image.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, left, 0, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  const data = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < data.data.length; i += 4) {
    const gray = Math.round((data.data[i] * 299 + data.data[i + 1] * 587 + data.data[i + 2] * 114) / 1000);
    data.data[i] = data.data[i + 1] = data.data[i + 2] = gray;
  }
  context.putImageData(data, 0, 0);
  return canvas;
}

async function recognize(image, left, right, language, segmentation) {
  const worker = await workerFor(language);
  await worker.setParameters({ tessedit_pageseg_mode: String(segmentation) });
  const crop = makeCrop(image, left, right);
  try {
    const { data } = await worker.recognize(crop, {}, { tsv: true, text: false, blocks: false });
    if (typeof data.tsv !== "string") throw new Error("OCR did not return text positions.");
    return data.tsv;
  } finally {
    crop.width = 0;
    crop.height = 0;
  }
}

export async function extractScreenshot(file, layout) {
  if (file.size > 12 * 1024 * 1024) throw new Error("Choose an image no larger than 12 MB.");
  if (!/\.(png|jpe?g|webp)$/i.test(file.name)) throw new Error("Choose a PNG, JPEG, or WebP screenshot.");
  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error("This image could not be opened. Try a PNG or JPEG screenshot.");
  }
  try {
    if (image.width * image.height > 20_000_000) throw new Error("Choose an image smaller than 20 megapixels.");
    const split = Math.round(image.width * (layout === "octopus" ? 0.74 : layout === "payme" ? 0.69 : 0.705));
    const right = Math.round(image.width * (layout === "octopus" ? 0.978 : layout === "payme" ? 0.987 : 1));
    const labels = await recognize(image, 0, layout === "hangseng-card" ? image.width : split, "eng+chi_tra", 11);
    const amounts = layout === "hangseng-card" ? "" : await recognize(image, split, right, "eng", 6);
    return parseScreenshot(labels, amounts, layout, image.width, image.height);
  } finally {
    image.close();
  }
}

function numericDate(year, month, day) {
  return Number(month) >= 1 && Number(month) <= 12 ?
    dateValue(day, months[Number(month) - 1], Number(year)) : null;
}

function parsedRow(date, parts, direction, amount, extra = {}) {
  const review = [];
  if (!date) review.push("date_missing");
  if (!parts.length) review.push("description_missing");
  if (!direction || !amount) review.push("amount_needs_review");
  return {
    date_candidate: iso(date), heading_date: iso(date), detail_date: null,
    description_lines: parts, direction, amount, currency: amount ? "HKD" : null, review, ...extra,
  };
}

const octopusDate = /\b(20\d{2})[-/]\s*(\d{2})[-/]\s*(\d{2})(?:\s+([01]\d|2[0-3]):([0-5]\d))?/;
const octopusAmount = /^([+-])(\d+(?:,\d{3})*\.\d{1,2})$/;
const octopusTraffic = /港鐵|九巴|龍運|城巴|富裕小輪|新渡輪|電車/;

function parseOctopus(labelsTsv, amountsTsv, width) {
  const labels = readLines(labelsTsv, Math.round(width * 0.145)).filter((line) => line.body && line.center > width * 0.24);
  const rows = [];
  for (const line of readLines(amountsTsv, 0)) {
    const amount = octopusAmount.exec(line.text.normalize("NFKC").replace(/\s+/g, "").replace(/[−–]/g, "-"));
    if (!amount) continue;
    const value = Number(amount[2].replaceAll(",", ""));
    if (value === 0) continue;
    const nearby = labels.filter((label) => Math.abs(label.center - line.center) < width * 0.067);
    const detail = nearby.map((label) => octopusDate.exec(label.body)).find(Boolean);
    const date = detail && numericDate(detail[1], detail[2], detail[3]);
    const parts = nearby.filter((label) => !octopusDate.test(label.body) && label.center < line.center + width * 0.015)
      .map((label) => label.body.replace(/\s+(?:查看最新|AEG)$/, "").trim())
      .filter((text) => /[\p{L}\p{N}]/u.test(text) && !/查看最新|消費摘要|交易紀錄|餘額/.test(text));
    const timestamp = date && detail[4] ? `${iso(date)}T${detail[4]}:${detail[5]}` : null;
    const row = parsedRow(date, parts, amount[1] === "+" ? "in" : "out", value.toFixed(2), {
      timestamp, kind: amount[1] === "-" && parts.some((text) => octopusTraffic.test(text.replace(/\s+/g, ""))) ? "traffic" : null,
    });
    if (!timestamp) row.review.push("time_missing");
    rows.push(row);
  }
  return rows;
}

const dayHeading = /^(\d{2})\/(\d{2})\/(20\d{2})$/;
const hangSengAmount = /^HKD\s*(\d+(?:,\d{3})*\.\d{2})(?:\s*(CR))?$/i;

function parseHangSeng(tsv, width) {
  const rows = [];
  let date = null;
  let todayRows = null;
  let previousAmount = 0;
  const lines = readLines(tsv, 0);
  for (const line of lines) {
    if (line.left < width * 0.1) {
      const heading = dayHeading.exec(line.text);
      if (heading) {
        date = numericDate(heading[3], heading[2], heading[1]);
        for (const row of todayRows ?? []) row.prior_date = iso(date);
        todayRows = null;
        previousAmount = line.center;
      } else if (todayHeading.test(line.text)) {
        date = null;
        todayRows = [];
        previousAmount = line.center;
      }
    }
    if (line.left < width * 0.6) continue;
    const amount = hangSengAmount.exec(line.text);
    if (!amount) continue;
    const lowerBound = Math.max(previousAmount, line.center - width * 0.25);
    const parts = lines.filter((label) => label.center >= lowerBound && label.center < line.center &&
      label.left >= width * 0.025 && label.left < width * 0.075 &&
      !dayHeading.test(label.text) && !todayHeading.test(label.text) && /[\p{L}\p{N}]/u.test(label.text) &&
      !/^Transaction History$/i.test(label.text))
      .map((label) => label.text.replace(/\s+>$/, ""));
    const row = parsedRow(date, parts, amount[2] ? "in" : "out", amount[1].replaceAll(",", ""));
    if (todayRows) {
      row.relative_date = "today";
      todayRows.push(row);
    }
    rows.push(row);
    previousAmount = line.center;
  }
  return rows;
}
