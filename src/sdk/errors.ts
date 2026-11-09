/** SDK errors. Messages never contain the API key, request bodies, or response bodies. */
export class PersonifyError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(message: string, opts: { status?: number | null; retryable?: boolean } = {}) {
    super(message);
    this.name = "PersonifyError";
    this.status = opts.status ?? null;
    this.retryable = opts.retryable ?? false;
  }
}
