import { isIP } from "node:net";
import { z } from "zod";

/** Reject obvious local destinations without making a network request.
 * A domain can still resolve privately or redirect: public reachability and
 * downstream Notion fetch behavior are NOT verified by this syntax check.
 */
// Run the raw-string check before z.url: Zod URL validation trims some
// whitespace before a subsequent refine, concealing the original spelling.
export const CREDENTIAL_FREE_HTTPS_URL_SCHEMA = z.string()
  .refine((value) => {
    if (!value.startsWith("https://") || /[\u0000-\u0020\u007f\\]/.test(value)) return false;
    const authority = value.slice("https://".length).split(/[/?#]/, 1)[0];
    return !!authority && !/[@%]/.test(authority);
  }, { message: "Expected a canonical HTTPS URL without ambiguous authority spelling." })
  .pipe(z.url({ protocol: /^https$/ }).refine((value) => {
  try {
    const url = new URL(value);
    // A final root-label dot denotes the same DNS name. Normalize only for
    // validation, leaving the original URL unchanged for the SDK.
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
    // Explicit local and reserved nonpublic namespaces, not a DNS lookup.
    const internalName = /(?:^|\.)(?:localhost|local|internal|lan|invalid|test|example|home\.arpa)$/.test(host);
    // Block IP literals, including WHATWG-normalized hexadecimal IPv4 and
    // bracketed IPv6, rather than relying on error-prone private-IP ranges.
    // Empty interior labels are not a valid DNS hostname.
    return !url.username && !url.password && host.includes(".") &&
      host.split(".").every(Boolean) && !isIP(host) && !internalName;
  } catch {
    return false;
  }
}, { message: "Expected a credential-free HTTPS URL without a local or IP-literal host." }));
