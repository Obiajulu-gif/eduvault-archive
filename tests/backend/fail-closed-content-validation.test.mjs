import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateUntrustedContent,
  ContentAuthorizationError,
} from '../../src/lib/validation/failClosedContentValidator.js';

const creator = { id: 'creator-1', role: 'CREATOR' };

test('normal path: valid PDF with %PDF magic bytes is allowed', async () => {
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj', 'ascii');
  const res = await validateUntrustedContent(
    { mimeType: 'application/pdf', buffer: pdf },
    { actor: creator }
  );
  assert.equal(res.allowed, true);
  assert.equal(res.decision, 'ALLOW');
});

test('failure path: spoofed PDF or XSS in markdown fails closed', async () => {
  const spoofed = Buffer.from('<script>alert(1)</script>', 'utf8');
  const pdfRes = await validateUntrustedContent(
    { mimeType: 'application/pdf', buffer: spoofed },
    { actor: creator }
  );
  assert.equal(pdfRes.allowed, false);
  assert.equal(pdfRes.reason, 'MAGIC_BYTE_MISMATCH');

  const mdRes = await validateUntrustedContent(
    { mimeType: 'text/markdown', buffer: spoofed },
    { actor: creator }
  );
  assert.equal(mdRes.allowed, false);
  assert.equal(mdRes.reason, 'DANGEROUS_MARKUP_DETECTED');
});

test('retry path: transient scanner failure recovers; persistent failure fails closed', async () => {
  const pdf = Buffer.from('%PDF-1.7\n...', 'ascii');
  let calls = 0;
  const recovered = await validateUntrustedContent(
    { mimeType: 'application/pdf', buffer: pdf },
    {
      actor: creator,
      maxRetries: 2,
      baseDelayMs: 1,
      scanner: async () => {
        calls += 1;
        if (calls < 2) throw new Error('SCANNER_TIMEOUT');
        return { clean: true };
      },
    }
  );
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.attempts, 2);

  const failedClosed = await validateUntrustedContent(
    { mimeType: 'application/pdf', buffer: pdf },
    {
      actor: creator,
      maxRetries: 1,
      baseDelayMs: 1,
      scanner: async () => {
        throw new Error('SCANNER_DOWN');
      },
    }
  );
  assert.equal(failedClosed.allowed, false);
  assert.equal(failedClosed.decision, 'REJECT');
  assert.equal(failedClosed.reason, 'SCANNER_UNAVAILABLE_FAIL_CLOSED');
});

test('authorization path: unauthorized role is rejected', async () => {
  const pdf = Buffer.from('%PDF-1.7\n...', 'ascii');
  await assert.rejects(
    () =>
      validateUntrustedContent(
        { mimeType: 'application/pdf', buffer: pdf },
        { actor: { id: 'guest-1', role: 'GUEST' } }
      ),
    (err) => err instanceof ContentAuthorizationError
  );
});
