import { parentPort, workerData } from "node:worker_threads";
import { PDFDocument } from "pdf-lib";
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import type { Block } from "./extraction";
import type { LocalPage, PdfCommand } from "./pdf";

const bytes = new Uint8Array(workerData as Uint8Array);
const port = parentPort;
if (!port) throw new Error("A worker port is required");

const maxPages = 300;
const maxPageCharacters = 60_000;
const maxPageBytes = 25 * 1024 * 1024;
let editable: PDFDocument | undefined;
type Cell = { x: number; end: number; text: string };
type Line = { y: number; cells: Cell[] };
type Bounds = [left: number, bottom: number, right: number, top: number];
type Operators = Awaited<ReturnType<typeof getResolvedPDFJS>>["OPS"];

function isRectangle(path: Float32Array, [left, bottom, right, top]: Float32Array) {
  // PDF.js packs rectangles as a move, three straight edges, and a close.
  if (path.length !== 13 || path[0] !== 0 || path[3] !== 1 || path[6] !== 1 || path[9] !== 1 || path[12] !== 4) return false;
  const corners = [1, 4, 7, 10];
  return left < right && bottom < top && corners.every((point, index) => {
    const x = path[point];
    const y = path[point + 1];
    const next = corners[(index + 1) % corners.length];
    const opposite = corners[(index + 2) % corners.length];
    return (x === left || x === right) && (y === bottom || y === top) &&
      (x === path[next]) !== (y === path[next + 1]) &&
      x !== path[opposite] && y !== path[opposite + 1];
  });
}

function hasOnlyTableGraphics(
  bounds: Bounds, { fnArray, argsArray }: { fnArray: number[]; argsArray: unknown[][] }, ops: Operators,
) {
  let offset = [0, 0];
  const stack: number[][] = [];
  for (const [index, operator] of fnArray.entries()) {
    if (operator === ops.save) stack.push(offset);
    if (operator === ops.restore) offset = stack.pop() ?? [0, 0];
    if (operator === ops.shadingFill || operator === ops.beginAnnotation || operator === ops.beginGroup ||
      operator === ops.paintFormXObjectBegin || operator === ops.beginMarkedContentProps ||
      operator === ops.setTextRenderingMode) return false;
    if (operator === ops.transform) {
      const args = argsArray[index];
      const [a, b, c, d, x, y] = args;
      if (a !== 1 || b !== 0 || c !== 0 || d !== 1 || typeof x !== "number" || typeof y !== "number") return false;
      offset = [offset[0] + x, offset[1] + y];
    }
    if (operator !== ops.constructPath) continue;
    const [paint, paths, pathBounds] = argsArray[index];
    if (paint === ops.endPath && pathBounds === null) continue;
    if (!(pathBounds instanceof Float32Array) || pathBounds.length !== 4 ||
      !Array.isArray(paths) || paths.length !== 1 || !(paths[0] instanceof Float32Array)) return false;
    const [left, bottom, right, top] = pathBounds;
    const path = paths[0];
    // Some writers emit a duplicate move before drawing a single line.
    const lineStart = path.length === 9 && path[0] === 0 && path[1] === path[4] && path[2] === path[5] ? 3 : 0;
    const straightRule = paint === ops.stroke && path.length === lineStart + 6 &&
      path[lineStart] === 0 && path[lineStart + 3] === 1 && (left === right || bottom === top);
    const filledRectangle = (paint === ops.fill || paint === ops.eoFill) && isRectangle(path, pathBounds);
    if ((!straightRule && !filledRectangle) || left + offset[0] < bounds[0] || bottom + offset[1] < bounds[1] ||
      right + offset[0] > bounds[2] || top + offset[1] > bounds[3]) return false;
  }
  return true;
}

function readAlignedTable(lines: Line[]) {
  const start = lines.findIndex(({ cells }) => cells.length > 1);
  if (start < 0) return;
  let end = start + 1;
  while (end < lines.length && lines[end].cells.length > 1) end++;
  const [header, ...body] = lines.slice(start, end);
  if (body.length < 2 || lines.slice(end).some(({ cells }) => cells.length > 1) ||
    header.cells.some(({ text }) => !/\p{L}/u.test(text))) return;

  const rowHeight = header.y - body[0].y;
  const aligned = body.every(({ y, cells }, index) => cells.length === header.cells.length &&
    Math.abs(y - (header.y - rowHeight * (index + 1))) <= 2 &&
    cells.every(({ x }, column) => Math.abs(x - header.cells[column].x) <= 1));
  // A shared numeric column distinguishes these grids from parallel prose columns.
  const numericColumn = header.cells.some((_, column) => body.every(({ cells }) =>
    /^[+−-]?\p{Sc}?\d[\d.,:/-]*(?:\s?[%‰])?$/u.test(cells[column]?.text ?? "")));
  if (!aligned || !numericColumn) return;

  const blocks: Block[] = [];
  const prose = (from: number, to: number) => {
    if (from < to) blocks.push({
      kind: "prose", text: lines.slice(from, to).map(({ cells }) => cells[0].text).join("\n"),
      title: "", headers: [], rows: [], notes: [],
    });
  };
  prose(0, start);
  blocks.push({
    kind: "table", text: "", title: "", headers: header.cells.map(({ text }) => text),
    rows: body.map(({ cells }) => cells.map(({ text }) => text)), notes: [],
  });
  prose(end, lines.length);
  const bounds: Bounds = [
    header.cells[0].x - rowHeight, body[body.length - 1].y - rowHeight,
    Math.max(...lines.slice(start, end).map(({ cells }) => cells[cells.length - 1].end)) + rowHeight,
    header.y + rowHeight,
  ];
  return { blocks, bounds };
}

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
        const rows: Line[] = [];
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
        rows.sort((a, b) => b.y - a.y);
        const columnStarts = rows.map(({ cells }) => {
          cells.sort((a, b) => a.x - b.x);
          return new Set(cells.slice(1).map(({ x }) => Math.round(x)));
        });
        const positioned = rows.map(({ y, cells }, index): Line => {
          const values: Cell[] = [];
          let end = -Infinity;
          for (const cell of cells) {
            const gap = cell.x - end;
            // Neighboring rows that share a left edge and column start can have narrow gutters.
            const aligned = gap >= 5 && gap <= 15 && [index - 1, index + 1].some((neighbor) => {
              const first = rows[neighbor]?.cells[0];
              if (!first || Math.abs(first.x - cells[0].x) > 1) return false;
              const x = Math.round(cell.x);
              const starts = columnStarts[neighbor];
              return starts.has(x - 1) || starts.has(x) || starts.has(x + 1);
            });
            if (gap > 15 || aligned) values.push({ ...cell });
            else {
              const last = values[values.length - 1];
              last.text += ` ${cell.text}`;
              last.end = Math.max(last.end, cell.end);
            }
            end = Math.max(end, cell.end);
          }
          return { y, cells: values };
        });
        const lines = positioned.map(({ cells }) => cells.map(({ text }) => text));
        const operations = await page.getOperatorList();
        const { OPS } = await getResolvedPDFJS();
        const images = new Set([
          OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
          OPS.paintImageMaskXObjectGroup, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup,
          OPS.paintSolidColorImageMask, OPS.paintImageMaskXObjectRepeat,
        ]);
        const text = lines.map((row) => row.join(" ")).join("\n");
        const separatedRows = lines.filter((row) => row.length >= 2).length;
        const hasImages = operations.fnArray.some((operator) => images.has(operator));
        const hasDrawing = operations.fnArray.some((operator) =>
          operator === OPS.constructPath || operator === OPS.shadingFill);
        const alignedTable = !hasImages && !text.includes("\uFFFD") ? readAlignedTable(positioned) : undefined;
        const blocks = alignedTable && hasOnlyTableGraphics(alignedTable.bounds, operations, OPS)
          ? alignedTable.blocks : undefined;
        const mode = blocks ? "local" : !text && !hasImages && !hasDrawing ? "blank"
          : !text || (hasImages && text.length < 100) ? "scanned"
            : separatedRows >= 2 || hasImages || hasDrawing ? "complex" : "local";
        port.postMessage({ result: { text, rows: lines, mode, blocks } satisfies LocalPage });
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
