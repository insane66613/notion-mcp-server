import { describe, expect, it } from 'vitest';
import { CREDENTIAL_FREE_HTTPS_URL_SCHEMA } from '../src/schema/public-https-url.js';

describe('credential-free HTTPS URL raw spelling', () => {
  it.each([
    ['ordinary public HTTPS', 'https://www.public-service.org/file.pdf'],
    ['query string', 'https://documents.public-service.org/a?x=1&y=2'],
    ['percent-encoded path and query', 'https://documents.public-service.org/%20/a?token=x%2By'],
    ['URL fragment', 'https://documents.public-service.org/a#section'],
    ['trailing DNS root dot', 'https://documents.public-service.org./a'],
  ])('accepts %s', (_label, url) => {
    expect(CREDENTIAL_FREE_HTTPS_URL_SCHEMA.safeParse(url).success).toBe(true);
  });

  it.each([
    ['empty userinfo', 'https://@public-service.org/file'],
    ['percent-encoded hostname', 'https://%70ublic-service.org/file'],
    ['backslash path delimiter', 'https://public-service.org\\file'],
    ['literal tab in path', 'https://public-service.org/\tfile'],
    ['leading whitespace', ' https://public-service.org/file'],
    ['trailing newline', 'https://public-service.org/file\n'],
    ['noncanonical uppercase scheme', 'HTTPS://public-service.org/file'],
    ['embedded userinfo credentials', 'https://user:pass@public-service.org/file'],
    ['insecure protocol', 'http://public-service.org/file'],
    ['loopback IPv4', 'https://127.0.0.1/file'],
    ['hexadecimal IPv4', 'https://0x7f000001/file'],
    ['loopback IPv6', 'https://[::1]/file'],
    ['internal suffix', 'https://files.internal/file'],
    ['localhost', 'https://localhost/file'],
  ])('rejects %s', (_label, url) => {
    expect(CREDENTIAL_FREE_HTTPS_URL_SCHEMA.safeParse(url).success).toBe(false);
  });
});
