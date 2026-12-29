/**
 * One CSV cell. Text that a spreadsheet program would run as a formula gets a leading quote, because
 * employees write some of the exported text themselves. Plain numbers such as -73.98 stay numbers.
 */
export function csvCell(value: unknown): string {
  const text = String(value ?? '');
  const isNumber = /^[+-]?\d+(\.\d+)?$/.test(text);
  const safe = !isNumber && /^\s*[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** A data: link for a CSV file. A plain "#" would cut the file off there. */
export function csvLink(csv: string): string {
  return 'data:text/csv;charset=utf-8,' + encodeURIComponent('\uFEFF' + csv);
}
