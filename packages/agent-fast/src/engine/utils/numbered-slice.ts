// The caller supplies already authorized, decoded lines and inclusive one-based bounds.
export function numberedSlice(
  lines: readonly string[],
  start: number,
  end: number,
): string[] {
  const width = String(end).length;
  return lines
    .slice(start - 1, end)
    .map((text, i) => String(start + i).padStart(width, " ") + ": " + text);
}
