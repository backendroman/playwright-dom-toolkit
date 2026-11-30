export type DomToolkitErrorCode =
  | 'NOT_FOUND'
  | 'NOT_READY'
  | 'VALIDATION'
  | 'AMBIGUOUS'
  | 'NO_MATCH'
  | 'NO_OPTIONS'
  | 'APPLY_FAILED'
  | 'DATE_DISABLED'
  | 'INVALID_INPUT'
  | 'TIMEOUT';

export class DomToolkitError extends Error {
  readonly code: DomToolkitErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: DomToolkitErrorCode,
    message: string,
    options?: ErrorOptions & { details?: Record<string, unknown> },
  ) {
    super(message, options);
    this.name = 'DomToolkitError';
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}
