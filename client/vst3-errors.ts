export class Vst3ProcessError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "Vst3ProcessError"; }
}
