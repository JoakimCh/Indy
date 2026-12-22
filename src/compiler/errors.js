/** A mistake in a program: `detail` says what, and `span` where. `errors` on the one thrown holds them all. */
export class IndyError extends Error {
  constructor(message, span) {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    super((span ? `${span.line}:${span.col}: ` : "") + message);
    Error.stackTraceLimit = limit;
    this.name = "IndyError";
    this.detail = message;
    this.span = span;
  }
}
