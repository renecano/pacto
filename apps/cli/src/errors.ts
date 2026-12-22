/** An error whose message is meant for the person at the terminal (in Spanish). */
export class UserError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = 'UserError';
  }
}

/** Remove anything that looks like a Pacto token from a string before it is shown or logged. */
export function redactTokens(text: string): string {
  return text.replace(/\bp[am]_[A-Za-z0-9_-]{8,}/g, '***');
}
