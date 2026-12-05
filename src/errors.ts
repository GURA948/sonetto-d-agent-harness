/** Only these fixed, content-free errors may cross the HTTP boundary. */
export class AppError extends Error {
  constructor(readonly code: string, readonly status = 400) {
    super(code);
  }
}
