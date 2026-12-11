/**
 * Reserved test mail domains (RFC 2606 / RFC 6761). The app's mailer marks a
 * send to these as "sent" without any transport, so the §C outbound check
 * excludes them. ONLY these: any other address that reaches status 'sent'
 * fails the run. Matched on the whole domain or a whole trailing label, never
 * a substring ("example.test.attacker.com" and "notexample.com" are real).
 */
const RESERVED_TLDS = ["test", "example", "invalid", "localhost"];
const RESERVED_DOMAINS = ["example.com", "example.net", "example.org"];

export function isReservedTestDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!d || d.includes("@")) return false;
  const labels = d.split(".");
  if (RESERVED_TLDS.includes(labels[labels.length - 1]!)) return true;
  return RESERVED_DOMAINS.some((r) => d === r || d.endsWith(`.${r}`));
}

/** Count of 'sent' rows to non-reserved domains, from per-domain counts. */
export function realSends(byDomain: Array<{ domain: string; n: number }>): number {
  return byDomain.reduce((sum, r) => sum + (isReservedTestDomain(r.domain) ? 0 : r.n), 0);
}
