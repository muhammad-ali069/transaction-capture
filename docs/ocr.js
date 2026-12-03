const relative = (path) => new URL(path, import.meta.url).href;
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const monthPattern = months.join("|");
const headingPattern = new RegExp(`^(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)[,.]?\\s+)?(\\d{1,2})\\s+(${monthPattern})\\s+(20\\d{2})$`, "i");
const detailPattern = new RegExp(`(?<!\\w)([0-9O]{1,2})(${monthPattern})(\\d{2})?(?!\\w)`, "gi");
const amountPattern = /^(?<prefix>HKD)?(?<number>\d{1,3}(?:,\d{3})+\.\d{2}|\d+\.\d{2})(?<suffix>HKD)?$/;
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
  for (const record of tsv.trim().split("\n").slice(1)) {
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
    return { text: joinWords(words), body: joinWords(words.filter((word) => word.left >= bodyStart)), center: (top + bottom) / 2 };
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
  const headings = [];
  const descriptions = [];
  for (const line of readLines(labelsTsv, Math.round(width * 0.145))) {
    const heading = headingPattern.exec(line.text);
    if (heading) headings.push({ center: line.center, value: dateValue(heading[1], heading[2], Number(heading[3])) });
    else if (line.body && !headingsToIgnore.has(line.text.toLowerCase())) descriptions.push(line);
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
    const split = Math.round(image.width * (layout === "payme" ? 0.69 : 0.705));
    const right = Math.round(image.width * (layout === "payme" ? 0.987 : 1));
    const labels = await recognize(image, 0, split, "eng+chi_tra", 11);
    const amounts = await recognize(image, split, right, "eng", 6);
    return parseScreenshot(labels, amounts, layout, image.width, image.height);
  } finally {
    image.close();
  }
}
