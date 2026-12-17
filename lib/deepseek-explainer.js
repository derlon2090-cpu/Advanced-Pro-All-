import { errorMessage } from './error-messages.js';

// Preserve the import contract during migration. No external model is called.
export async function explainIssueWithDeepSeek({ code } = {}) {
  return errorMessage(code);
}
