// The workflow passes the certificate on main only, and an unset secret arrives as ''.
// electron-builder would resolve that to the project directory, so a branch run signs ad hoc
// instead: Apple silicon does not start an unsigned app. Main publishes, so it must not.
export function macSigningConfig(platform = process.platform, env = process.env) {
  if (platform !== 'darwin' || env.CSC_LINK !== '') return {};
  if (env.GITHUB_REF === 'refs/heads/main') throw new Error('CSC_LINK is empty on main, which publishes signed macOS packages');
  delete env.CSC_LINK;
  delete env.CSC_KEY_PASSWORD;
  return { mac: { identity: '-' } };
}
