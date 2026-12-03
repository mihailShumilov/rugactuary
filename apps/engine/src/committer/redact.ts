/** Remove URLs (the Helius URL carries an API key) and api-key values from text bound for logs or D1. */
export function redact(s: string): string {
  return s
    .replace(/https?:\/\/\S+/g, "[url]")
    .replace(/Invalid URL: .*/g, "Invalid URL: [redacted]")
    .replace(/api[-_]?key=[^&\s"]+/gi, "api-key=[redacted]");
}
