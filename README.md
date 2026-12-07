# Transaction Capture

Transaction Capture is my personal vibe coding project. I built it to extract transactions from banking app and PayMe screenshots and turn them into structured rows I can paste into my DIY expense logging template.

The app is entirely open source and privacy focused. It is a static website with no server-side processing of screenshots, transaction data, or Config files.

[Open Transaction Capture](https://muhammad-ali069.github.io/transaction-capture/) · [About this site](https://muhammad-ali069.github.io/transaction-capture/#about)

## How to use it

1. Choose the source account and select one or more screenshots from its transaction history.
2. Review extracted dates, amounts, payment directions, and classifications. Open **Transfers** and choose **Combine into one record** when a debit and credit describe the same transfer. The result is one spreadsheet row. Choose **Undo transfer decision** to restore both entries.
3. Copy ready rows to a spreadsheet or download a CSV. The CSV includes the seven column headers.
4. To customize the accounts and categories, download the Config template and upload your edited CSV. In **Rules**, create recurring classifications and export a JSON backup to reuse them in another browser.

To get started with rules, use **Rules → Download sample rule → Import rules**. The sample classifies an outgoing HSBC transaction whose description contains `TO PAYME(HSBC)` as a top-up to PayMe. After import, you can edit it in the Rules list. [Download the sample rule](https://muhammad-ali069.github.io/transaction-capture/rules-template.json)

The app supports HSBC banking, PayMe, Octopus, Hang Seng Mastercard, and HSBC Red Mastercard screenshot layouts. The default Config uses sample accounting labels.

Octopus fares classified as Traffic are combined into a daily export row after review. Fees that clearly match a card purchase on the same screenshot and date are added to that purchase at export. Use **Keep fee separate** to override a suggested match.

## Privacy

GitHub Pages serves the app, its sample Config, and the OCR engine and language models. The OCR worker runs on your device. The app processes selected images in memory and does not upload them, extracted transaction rows, or your Config. Rules and imported Config labels are stored in browser local storage for this site. Refreshing clears the transaction review. Files you export and the rows you paste are under your control.

To inspect the data flow, start with [the page logic](docs/app.js), [the OCR worker setup](docs/ocr.js), and [the spreadsheet export](docs/spreadsheet.js). The app and OCR assets are served from the same site.

## Run locally

With Python 3 installed, run this from the repository root and open `http://localhost:8000/` in your browser.

```sh
python3 -m http.server 8000 --directory docs
```

## Deploy

GitHub Pages serves `main` from `/docs`. The CSS, app code, and OCR assets are already in that folder.

## License

The Transaction Capture application code is licensed under [MIT](LICENSE). The bundled Tesseract OCR assets retain their Apache 2.0 licenses. See [Third-Party Notices](THIRD-PARTY-NOTICES.md).
