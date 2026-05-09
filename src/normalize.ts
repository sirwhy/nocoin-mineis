// Server-side normalization, replicated locally so we can deduplicate /
// pre-validate candidate answers before paying an HTTP round trip.
//
// Per soul.md: "Compute the canonical answer (lowercase, trimmed,
// single-spaced — the server normalizes the same way)."
//
// Empirically the server keeps hyphens intact (e.g. answer "mlwe" wins where
// "module-lwe" loses for the Kyber puzzle), so we only collapse whitespace.

export function normalizeAnswer(raw: string): string {
  return raw.toLowerCase().trim().replace(/\s+/g, " ");
}

// Strip wrapping punctuation an LLM might add (quotes, full stops, trailing
// commas) without touching internal hyphens or alphanumerics.
export function stripWrapping(raw: string): string {
  return raw
    .replace(/^[\s"'`*_(\[{<]+/, "")
    .replace(/[\s"'`*_)\]}>.,;:!?]+$/, "");
}
