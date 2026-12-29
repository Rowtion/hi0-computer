import { redactSecrets } from '../secret-redaction.js';

export {
  StreamingLiveTranscriptSanitizer,
  sanitizeLiveTranscriptText,
} from '@hi0/protocol';

export function scrubSecretText(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('[redacted-key]');
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) {
      out = out.split(encoded).join('[redacted-key]');
    }
  }
  return redactSecrets(out);
}
