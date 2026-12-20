/**
 * Shortens `str` to at most `maxLen` characters plus an ellipsis, cutting at
 * the last space when that space is past the 10th character.
 */
export function truncateWords(str: string, maxLen: number): string {
  if (!str || str.length <= maxLen) return str;
  const truncated = str.slice(0, maxLen);
  const lastSpace = truncated.lastIndexOf(" ");
  return (lastSpace > 10 ? truncated.slice(0, lastSpace) : truncated).trim() + "…";
}
