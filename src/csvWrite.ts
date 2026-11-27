// CSV output helpers. Text cells that start with = + - @ (or tab/CR) are
// prefixed with an apostrophe so a bio like "=HYPERLINK(...)" can't run as a
// formula when a client opens the export in Excel/Sheets.

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ""; // unknown stays empty
  if (typeof value === "number") return String(value);
  let s = value instanceof Date ? value.toISOString() : String(value);
  if (FORMULA_START.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function csvRow(values: unknown[]): string {
  return values.map(csvCell).join(",");
}
