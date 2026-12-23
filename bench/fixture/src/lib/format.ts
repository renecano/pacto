export const formatMoney = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
export const formatDate = (d: Date): string => d.toISOString().slice(0, 10);

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}
