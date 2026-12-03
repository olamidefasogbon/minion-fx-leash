/** The contract would reject this call. `reason` is its custom error name. */
export class Refusal extends Error {
  constructor(readonly reason: string) {
    super(`the vault refused: ${reason}`);
    this.name = "Refusal";
  }
}
