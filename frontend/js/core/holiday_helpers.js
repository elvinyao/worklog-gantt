// Holiday feed settings helpers (zero-DOM)

// "祝日、Public holiday , ,x" -> ['祝日', 'Public holiday', 'x'] (comma, ideographic comma or newline; no duplicates)
export function splitKeywordList(text) {
  const seen = new Set();
  const out = [];
  for (const part of String(text ?? '').split(/[,、\n]+/)) {
    const word = part.trim();
    if (word && !seen.has(word)) {
      seen.add(word);
      out.push(word);
    }
  }
  return out;
}

// Country name for a feed preset in the interface language ("JP" -> 日本 / Japan).
// Falls back to the code where the browser has no region names.
export function regionLabel(code, locale) {
  const region = String(code ?? '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(region)) return String(code ?? '');
  try {
    return new Intl.DisplayNames([locale || 'en'], { type: 'region' }).of(region) || region;
  } catch {
    return region;
  }
}
