/** The calendar day on this device as YYYY-MM-DD. toISOString() gives the UTC day, which can differ. */
export function localYMD(date: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
