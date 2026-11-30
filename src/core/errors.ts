/** A failure worth retrying: a network blip, a nonce race, an RPC timeout. */
export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientError";
  }
}
