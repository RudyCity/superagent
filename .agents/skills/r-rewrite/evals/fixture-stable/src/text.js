// Stable text utilities — single implementation, no duplication, no defects.
// This module is the control case: healthy, well-tested, boring on purpose.
export function slugify(input) {
  if (input === null || input === undefined) return "";
  return String(input)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function truncateWords(input, maxWords) {
  if (input === null || input === undefined) return "";
  const words = String(input).trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(" ");
  return words.slice(0, maxWords).join(" ") + "…";
}

export function initials(name) {
  if (!name) return "";
  return String(name)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase())
    .join("");
}

export function capitalize(input) {
  if (!input) return "";
  const s = String(input);
  return s.charAt(0).toUpperCase() + s.slice(1);
}
