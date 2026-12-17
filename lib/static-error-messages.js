import { errorMessage } from './error-messages.js';

// Deterministic local messages. No external model is called.
export function staticErrorMessage({ code } = {}) {
  return errorMessage(code);
}
