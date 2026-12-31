import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  deriveEd25519PublicKeyPem,
  generateUpdateSigningKeyPair,
  normalizePublicKeyList,
  parseEd25519PrivateKey,
  parseEd25519PublicKey,
  signReleaseManifest,
  verifyReleaseManifestSignature,
} from '../src/update-signature.js';

test('normalizePublicKeyList handles null, undefined, arrays, escaped PEM blocks, comma-separated keys, and deduplication', () => {
  assert.deepEqual(normalizePublicKeyList(undefined), []);
  assert.deepEqual(normalizePublicKeyList(null), []);
  assert.deepEqual(normalizePublicKeyList('   '), []);

  const kp1 = generateUpdateSigningKeyPair();
  const kp2 = generateUpdateSigningKeyPair();
  const pem2 = deriveEd25519PublicKeyPem(kp2.privateKeyPem).trim();
  const escapedPem2 = pem2.replace(/\n/g, '\\n');

  assert.deepEqual(
    normalizePublicKeyList(` ${kp1.publicKeyBase64} , ${escapedPem2} , ${kp1.publicKeyBase64} `),
    [pem2, kp1.publicKeyBase64],
  );

  assert.deepEqual(
    normalizePublicKeyList([escapedPem2, `${kp1.publicKeyBase64},${kp2.publicKeyBase64}`, pem2]),
    [pem2, kp1.publicKeyBase64, kp2.publicKeyBase64],
  );
});

test('parseEd25519PublicKey and parseEd25519PrivateKey accept raw, DER, PEM, and escaped PEM Ed25519 keys', () => {
  const kp = generateUpdateSigningKeyPair();
  const derivedPem = deriveEd25519PublicKeyPem(kp.privateKeyPem);
  const escapedPubPem = derivedPem.trim().replace(/\n/g, '\\n');
  const escapedPrivPem = kp.privateKeyPem.trim().replace(/\n/g, '\\n');

  const parsedPrivFromPem = parseEd25519PrivateKey(kp.privateKeyPem);
  const parsedPrivFromEscaped = parseEd25519PrivateKey(escapedPrivPem);
  const privDerBase64 = parsedPrivFromPem
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64');
  const parsedPrivFromDer = parseEd25519PrivateKey(privDerBase64);

  assert.equal(parsedPrivFromPem.asymmetricKeyType, 'ed25519');
  assert.equal(parsedPrivFromEscaped.asymmetricKeyType, 'ed25519');
  assert.equal(parsedPrivFromDer.asymmetricKeyType, 'ed25519');

  const parsedPubFromRaw = parseEd25519PublicKey(kp.publicKeyBase64);
  const parsedPubFromPem = parseEd25519PublicKey(derivedPem);
  const parsedPubFromEscaped = parseEd25519PublicKey(escapedPubPem);
  const pubDerBase64 = parsedPubFromPem
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
  const parsedPubFromDer = parseEd25519PublicKey(pubDerBase64);

  assert.equal(parsedPubFromRaw.asymmetricKeyType, 'ed25519');
  assert.equal(parsedPubFromPem.asymmetricKeyType, 'ed25519');
  assert.equal(parsedPubFromEscaped.asymmetricKeyType, 'ed25519');
  assert.equal(parsedPubFromDer.asymmetricKeyType, 'ed25519');
});

test('parseEd25519PublicKey and parseEd25519PrivateKey reject empty inputs and non-Ed25519 keys', () => {
  assert.throws(() => parseEd25519PublicKey(''), /Empty Ed25519 public key/);
  assert.throws(() => parseEd25519PublicKey('   '), /Empty Ed25519 public key/);
  assert.throws(() => parseEd25519PublicKey('!!!'), /Invalid base64 Ed25519 public key/);

  assert.throws(() => parseEd25519PrivateKey(''), /Empty Ed25519 private key/);
  assert.throws(() => parseEd25519PrivateKey('   '), /Empty Ed25519 private key/);
  assert.throws(() => parseEd25519PrivateKey('!!!'), /Invalid base64 Ed25519 private key/);

  const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPubPem = ecPair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const ecPrivPem = ecPair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

  assert.throws(
    () => parseEd25519PublicKey(ecPubPem),
    /Expected Ed25519 public key, received ec/,
  );
  assert.throws(
    () => parseEd25519PrivateKey(ecPrivPem),
    /Expected Ed25519 private key, received ec/,
  );
  assert.throws(
    () => deriveEd25519PublicKeyPem(ecPrivPem),
    /Expected Ed25519 private key, received ec/,
  );

  const kp = generateUpdateSigningKeyPair();
  const signed = signReleaseManifest({ version: '0.4.0' }, kp.privateKeyPem);
  assert.deepEqual(verifyReleaseManifestSignature(signed, ecPubPem), {
    valid: false,
    reason: 'Expected Ed25519 public key, received ec',
  });
  const emptyRes = verifyReleaseManifestSignature(signed, '');
  assert.equal(emptyRes.valid, false);
  assert.match(emptyRes.reason ?? '', /^Invalid Ed25519 public key:/);
});

test('deriveEd25519PublicKeyPem derives SPKI PEM that verifies manifests signed by PEM, escaped PEM, and DER private keys', () => {
  const kp = generateUpdateSigningKeyPair();
  const escapedPrivPem = kp.privateKeyPem.trim().replace(/\n/g, '\\n');
  const privDerBase64 = parseEd25519PrivateKey(kp.privateKeyPem)
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64');

  const derivedFromPem = deriveEd25519PublicKeyPem(kp.privateKeyPem);
  const derivedFromEscaped = deriveEd25519PublicKeyPem(escapedPrivPem);
  const derivedFromDer = deriveEd25519PublicKeyPem(privDerBase64);

  assert.equal(derivedFromEscaped, derivedFromPem);
  assert.equal(derivedFromDer, derivedFromPem);
  assert.match(derivedFromPem, /-----BEGIN PUBLIC KEY-----/);

  const signed = signReleaseManifest({ version: '0.4.0', releaseName: 'Hi0 v0.4.0' }, escapedPrivPem);
  assert.deepEqual(verifyReleaseManifestSignature(signed, derivedFromPem), { valid: true });
  assert.deepEqual(verifyReleaseManifestSignature(signed, kp.publicKeyBase64), { valid: true });
});
