/** A confirmed log event cannot be reconstructed from verifiable game rules. */
export class UnreplayableReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreplayableReportError";
  }
}
