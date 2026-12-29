// Only explicit successful server states count. A delivered code is not a login.
const confirmedStates = new Set([
  'code_confirmed_and_logged', 'login_confirmed', 'login_confirmed_final',
  'login_confirmed_reset_available', 'login_confirmed_reset_unavailable'
]);

export function isConfirmedLogin(status) {
  return confirmedStates.has(status);
}
