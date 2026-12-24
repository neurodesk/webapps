// The workflow passes the certificate on main only, and an unset secret arrives as ''.
// electron-builder would resolve that to the project directory, so a run without it signs ad hoc
// instead: Apple silicon does not start an unsigned app. A suite to be published must be signed,
// also when the certificate is there but has no valid identity, which is only a warning by default.
export function macSigningConfig(platform = process.platform, env = process.env) {
  if (platform !== 'darwin') return {};
  if (env.NEURODESK_SIGNING_REQUIRED === '1') {
    if (!env.CSC_LINK) throw new Error('CSC_LINK is empty, and a published macOS suite must be signed');
    return { forceCodeSigning: true };
  }
  if (env.CSC_LINK !== '') return {};
  delete env.CSC_LINK;
  delete env.CSC_KEY_PASSWORD;
  return { mac: { identity: '-' } };
}
