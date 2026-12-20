import { VidepeLogo } from '@/components/VidepeLogo';
import { LoadingSpinner } from '@/components/LoadingSpinner';

// Shown while a Shanoir launch signs in (redirect to Keycloak and back) — usually under a
// second per step. Fades in after a short delay, so fast sign-ins don't flash it at all.
export function ShanoirSignInPage() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="animate-delayed-fade-in min-h-screen flex flex-col items-center justify-center gap-4 p-6 text-center bg-background text-foreground"
    >
      <VidepeLogo />
      {/* Loading Spinner */}
      <LoadingSpinner className="mt-6" />
      {/* Explanatory text */}
      <h1 className="text-xl font-semibold">Signing in to Shanoir…</h1>
      <p className="max-w-xl text-foreground">VIDEPE will open the examination in a moment.</p>
    </div>
  );
}
export function ShanoirErrorPage({ error }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-2 text-center bg-background text-foreground">
      <VidepeLogo />
      {/* Title */}
      <h1 className="text-xl font-semibold">VIDEPE could not be opened</h1>
      {/* Error message */}
      <p className="max-w-xl whitespace-pre-line text-alert pb-6">
        {error?.message ?? String(error)}
      </p>
      {/* Action text */}
      <div className="text-sm">
        <p>Reopen VIDEPE from Shanoir</p>
        <p>or</p>
        <p>
          Open{' '}
          <a className="underline" href={import.meta.env.BASE_URL}>
            VIDEPE without Shanoir
          </a>{' '}
          to view local files.
        </p>
      </div>
    </div>
  );
}
