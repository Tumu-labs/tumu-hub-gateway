export type ErrorKind = 'invalid' | 'missing' | 'conflict' | 'unavailable';

// 只有明确可对外展示的业务错误使用该类型；内部异常由 HTTP 层统一脱敏。
export class DomainError extends Error {
  readonly kind: ErrorKind;

  constructor(kind: ErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}
