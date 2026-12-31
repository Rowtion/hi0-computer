import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

/** ASN.1 DER SPKI header for a 32-byte raw Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface GeneratedUpdateSigningKeyPair {
  /** Base64-encoded 32-byte raw Ed25519 public key (safe to embed in builds/config). */
  publicKeyBase64: string;
  /** PKCS#8 PEM-encoded Ed25519 private key (keep offline with 0600 permissions). */
  privateKeyPem: string;
}

export interface ManifestSignatureVerificationResult {
  valid: boolean;
  reason?: string;
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      const entry = src[key];
      if (entry !== undefined) {
        out[key] = sortJsonValue(entry);
      }
    }
    return out;
  }
  return value;
}

/**
 * Deterministic canonical JSON encoding of a release manifest with top-level
 * signature metadata stripped so Ed25519 signing/verification is independent
 * of JSON key order or whitespace.
 */
export function canonicalizeReleaseManifest(manifest: Record<string, unknown>): string {
  const clone: Record<string, unknown> = {};
  for (const key of Object.keys(manifest).sort()) {
    if (key === 'signature' || key === 'signatureAlg') continue;
    const val = manifest[key];
    if (val !== undefined) {
      clone[key] = sortJsonValue(val);
    }
  }
  return JSON.stringify(clone);
}

export function generateUpdateSigningKeyPair(): GeneratedUpdateSigningKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub =
    spkiDer.length === ED25519_SPKI_PREFIX.length + 32 &&
    spkiDer.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
      ? spkiDer.subarray(ED25519_SPKI_PREFIX.length)
      : spkiDer;
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return {
    publicKeyBase64: rawPub.toString('base64'),
    privateKeyPem,
  };
}

/**
 * Normalize single or multiple Ed25519 public key inputs (PEM blocks with real or
 * escaped `\n` newlines, or comma-separated base64 raw/SPKI keys) into a
 * deduplicated list of non-empty key strings.
 */
export function normalizePublicKeyList(
  input: string | readonly string[] | null | undefined,
): string[] {
  if (!input) return [];
  const rawList = typeof input === 'string' ? [input] : input;
  const out: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized =
      trimmed.includes('BEGIN PUBLIC KEY') && trimmed.includes('\\n')
        ? trimmed.replace(/\\n/g, '\n')
        : trimmed;
    const pemRe = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g;
    let matchedPem = false;
    let m: RegExpExecArray | null;
    while ((m = pemRe.exec(normalized)) !== null) {
      matchedPem = true;
      out.push(m[0].trim());
    }
    const remainder = matchedPem ? normalized.replace(pemRe, '') : normalized;
    for (const part of remainder.split(',')) {
      const key = part.trim();
      if (key) out.push(key);
    }
  }
  return Array.from(new Set(out));
}

export function parseEd25519PublicKey(input: string): KeyObject {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty Ed25519 public key');
  }
  let keyObj: KeyObject;
  if (trimmed.includes('BEGIN PUBLIC KEY')) {
    const normalizedPem = trimmed.includes('\\n') ? trimmed.replace(/\\n/g, '\n') : trimmed;
    keyObj = createPublicKey({ key: normalizedPem, format: 'pem', type: 'spki' });
  } else {
    const derOrRaw = Buffer.from(trimmed, 'base64');
    if (derOrRaw.length === 0) {
      throw new Error('Invalid base64 Ed25519 public key');
    }
    const spki =
      derOrRaw.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, derOrRaw]) : derOrRaw;
    keyObj = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `Expected Ed25519 public key, received ${keyObj.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  return keyObj;
}

export function parseEd25519PrivateKey(input: string): KeyObject {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty Ed25519 private key');
  }
  let keyObj: KeyObject;
  if (trimmed.includes('BEGIN PRIVATE KEY')) {
    const normalizedPem = trimmed.includes('\\n') ? trimmed.replace(/\\n/g, '\n') : trimmed;
    keyObj = createPrivateKey({ key: normalizedPem, format: 'pem', type: 'pkcs8' });
  } else {
    const der = Buffer.from(trimmed, 'base64');
    if (der.length === 0) {
      throw new Error('Invalid base64 Ed25519 private key');
    }
    keyObj = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `Expected Ed25519 private key, received ${keyObj.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  return keyObj;
}

/**
 * Derive a SPKI PEM-encoded Ed25519 public key from a PKCS#8 Ed25519 private key
 * (PEM, escaped-newline PEM, or base64 DER).
 */
export function deriveEd25519PublicKeyPem(privateKeyInput: string): string {
  const keyObj = parseEd25519PrivateKey(privateKeyInput);
  return createPublicKey(keyObj).export({ format: 'pem', type: 'spki' }).toString();
}

/**
 * Return a shallow copy of `manifest` annotated with `signatureAlg: "ed25519"`
 * and a base64 Ed25519 `signature` over its canonical JSON representation.
 */
export function signReleaseManifest<T extends Record<string, unknown>>(
  manifest: T,
  privateKeyInput: string,
): T & { signatureAlg: 'ed25519'; signature: string } {
  const keyObj = parseEd25519PrivateKey(privateKeyInput);
  const payload = Buffer.from(canonicalizeReleaseManifest(manifest), 'utf8');
  const sig = sign(null, payload, keyObj);
  return {
    ...manifest,
    signatureAlg: 'ed25519',
    signature: sig.toString('base64'),
  };
}

/**
 * Verify the Ed25519 signature embedded in a release manifest against a pinned public key.
 */
export function verifyReleaseManifestSignature(
  manifest: Record<string, unknown>,
  publicKeyInput: string,
): ManifestSignatureVerificationResult {
  const rawSig = typeof manifest.signature === 'string' ? manifest.signature.trim() : '';
  if (!rawSig) {
    return { valid: false, reason: 'Manifest is missing Ed25519 signature' };
  }
  const alg = typeof manifest.signatureAlg === 'string' ? manifest.signatureAlg.trim().toLowerCase() : 'ed25519';
  if (alg !== 'ed25519') {
    return { valid: false, reason: `Unsupported manifest signature algorithm: ${alg}` };
  }
  const sigBuf = Buffer.from(rawSig, 'base64');
  if (sigBuf.length !== 64) {
    return { valid: false, reason: 'Invalid Ed25519 signature length' };
  }
  let keyObj: KeyObject;
  try {
    keyObj = parseEd25519PublicKey(publicKeyInput);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      reason: message.startsWith('Expected Ed25519 public key,')
        ? message
        : `Invalid Ed25519 public key: ${message}`,
    };
  }
  const payload = Buffer.from(canonicalizeReleaseManifest(manifest), 'utf8');
  const ok = verify(null, payload, keyObj, sigBuf);
  return ok ? { valid: true } : { valid: false, reason: 'Ed25519 signature mismatch' };
}
