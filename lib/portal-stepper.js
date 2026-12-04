export function portalSteps(credentials, device, result) {
  const done = [Boolean(credentials), Boolean(device), Boolean(result)];
  return done.map((complete, index) => !done.slice(0, index).every(Boolean) ? 'waiting' : complete ? 'complete' : 'active');
}
