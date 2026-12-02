import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { describe, it } from 'node:test';
import type { Kernel } from '@neusym/kernel';
import { createOperatorServer } from '../src/index.js';

/** A throwaway self-signed certificate for 127.0.0.1, or undefined without the openssl CLI. */
function selfSigned(dir: string, name: string): { cert: Buffer; key: Buffer } | undefined {
  const cert = join(dir, `${name}.crt`);
  const key = join(dir, `${name}.key`);
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', `/CN=${name}`,
        '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
      { stdio: 'ignore' }
    );
  } catch {
    return undefined;
  }
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

function get(url: string, ca: Buffer): Promise<{ status: number; subject: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { ca, agent: false }, (res) => {
      const subject = (res.socket as TLSSocket).getPeerCertificate().subject?.CN ?? '';
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, subject: String(subject) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const dir = mkdtempSync(join(tmpdir(), 'neusym-tls-'));
const first = selfSigned(dir, 'first');
const second = first ? selfSigned(dir, 'second') : undefined;

describe('@neusym/server native TLS', { skip: first && second ? false : 'the openssl CLI is not available' }, () => {
  it('serves HTTPS with the given certificate and swaps in a renewed one without restarting', async () => {
    const kernel = { getPort: () => undefined } as unknown as Kernel;
    const srv = createOperatorServer({ kernel, tls: first! });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/);
      assert.deepEqual(await get(`${url}/livez`, first!.cert), { status: 200, subject: 'first' });
      srv.setTls(second!);
      assert.deepEqual(await get(`${url}/livez`, second!.cert), { status: 200, subject: 'second' });
      await assert.rejects(get(`${url}/livez`, first!.cert), 'the old certificate is no longer served');
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('setTls refuses a server created without tls', () => {
    const srv = createOperatorServer({ kernel: { getPort: () => undefined } as unknown as Kernel });
    assert.throws(() => srv.setTls(first!), /needs a server created with tls/);
  });
});
