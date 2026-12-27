/** A moment as the server writes it into JSON, so that it can be shown and compared. */
export function isServerDate(value: string): boolean {
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}
