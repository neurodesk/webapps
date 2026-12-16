import assert from 'node:assert/strict';
import test from 'node:test';
import { parseComputeOrigins } from '../src/server.js';

test('compute origins come only from absolute http(s) URLs in the environment', () => {
  assert.deepEqual([...parseComputeOrigins(undefined)], []);
  const origins = parseComputeOrigins(' http://127.0.0.1:8766/ , https://compute.clinic.local:8765/nesvor/');
  assert.deepEqual([...origins], ['http://127.0.0.1:8766', 'https://compute.clinic.local:8765']);
  assert.equal(origins.has(new URL('https://compute.clinic.local:8765/api/v1/dicom/searches').origin), true);
  assert.equal(origins.has(new URL('http://compute.clinic.local:8765/api/v1/dicom/searches').origin), false, 'scheme downgrade is not admitted');
  assert.equal(origins.has(new URL('https://compute.clinic.local:8042/instances').origin), false, 'different port (e.g. Orthanc admin) is not admitted');
  assert.throws(() => parseComputeOrigins('compute.clinic.local:8765'), /not a URL|http/);
  assert.throws(() => parseComputeOrigins('file:///etc/passwd'), /http/);
  assert.throws(() => parseComputeOrigins('https://user:secret@compute.clinic.local:8765'), /credentials/);
});
