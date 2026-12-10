import { parentPort, workerData } from "node:worker_threads";
import { PDFDocument } from "pdf-lib";
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import type { LocalPage, PdfCommand } from "./pdf";

const bytes = new Uint8Array(workerData as Uint8Array);
const port = parentPort;
if (!port) throw new Error("A worker port is required");

const maxPages = 300;
const maxPageCharacters = 60_000;
const maxPageBytes = 25 * 1024 * 1024;
let editable: PDFDocument | undefined;
const pdf = await getDocumentProxy(bytes.slice(), {
  disableFontFace: true,
  maxImageSize: 32_000_000,
  stopAtErrors: true,
  verbosity: 0,
});
if (pdf.numPages < 1 || pdf.numPages > maxPages) {
  port.postMessage({ error: "PDF_PAGE_LIMIT" });
} else {
  port.postMessage({ result: pdf.numPages });
  port.on("message", async (command: PdfCommand) => {
    try {
      if (command.kind === "validate") {
        editable = await PDFDocument.load(bytes, { throwOnInvalidObject: true, updateMetadata: false });
        if (editable.getPageCount() !== pdf.numPages) throw new Error("Page count mismatch");
        for (let page = 1; page <= pdf.numPages; page++) await pdf.getPage(page);
        port.postMessage({ result: pdf.numPages });
      } else if (command.kind === "extract") {
        const page = await pdf.getPage(command.page);
        const parsed = await page.getTextContent();
        const rows: Array<{ y: number; cells: Array<{ x: number; end: number; text: string }> }> = [];
        let characterCount = 0;
        for (const item of parsed.items) {
          if (!("str" in item) || !item.str.trim()) continue;
          characterCount += item.str.length;
          if (characterCount > maxPageCharacters || rows.length > 2000) {
            port.postMessage({ error: "PDF_PAGE_TOO_COMPLEX" });
            return;
          }
          const x = item.transform[4];
          const y = item.transform[5];
          let row = rows.find((candidate) => Math.abs(candidate.y - y) <= 2);
          if (!row) {
            row = { y, cells: [] };
            rows.push(row);
          }
          row.cells.push({ x, end: x + item.width, text: item.str.trim() });
        }
        const lines = rows.sort((a, b) => b.y - a.y).map(({ cells }) => {
          const values: string[] = [];
          let end = -Infinity;
          for (const cell of cells.sort((a, b) => a.x - b.x)) {
            if (cell.x - end > 15) values.push(cell.text);
            else values[values.length - 1] += ` ${cell.text}`;
            end = Math.max(end, cell.end);
          }
          return values;
        });
        const operations = await page.getOperatorList();
        const { OPS } = await getResolvedPDFJS();
        const images = new Set([
          OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
          OPS.paintImageMaskXObjectGroup, OPS.paintImageXObjectRepeat,
        ]);
        const text = lines.map((row) => row.join(" ")).join("\n");
        const separatedRows = lines.filter((row) => row.length >= 2).length;
        const hasImages = operations.fnArray.some((operator) => images.has(operator));
        const hasDrawing = operations.fnArray.some((operator) =>
          operator === OPS.constructPath || operator === OPS.shadingFill);
        const mode = !text && !hasImages && !hasDrawing ? "blank"
          : !text || (hasImages && text.length < 100) ? "scanned"
            : separatedRows >= 2 || hasImages || hasDrawing ? "complex" : "local";
        port.postMessage({ result: { text, rows: lines, mode } satisfies LocalPage });
        page.cleanup();
      } else {
        editable ??= await PDFDocument.load(bytes, { throwOnInvalidObject: true, updateMetadata: false });
        const single = await PDFDocument.create();
        const [page] = await single.copyPages(editable, [command.page - 1]);
        single.addPage(page);
        const isolated = await single.save();
        if (isolated.length > maxPageBytes) port.postMessage({ error: "PDF_PAGE_TOO_COMPLEX" });
        else port.postMessage({ result: isolated });
      }
    } catch {
      port.postMessage({ error: command.kind === "validate" ? "INVALID_PDF" : "PDF_PAGE_UNREADABLE" });
    }
  });
}
