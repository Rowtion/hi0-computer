export class VmLifecycleError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code: string, statusCode = 400) {
    super(message);
    this.name = 'VmLifecycleError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
