export class LoopForgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoopForgeError";
  }
}
