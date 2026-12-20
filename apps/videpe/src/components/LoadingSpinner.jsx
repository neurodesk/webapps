import { cn } from '../utils/utils';

/**
 * Spinning circle shown while something loads or processes (imaging volumes, EEG traces, the
 * Shanoir sign-in). Only the circle: callers position it, e.g. centered in an overlay.
 * @param {string} [className] - extra classes, e.g. for spacing.
 */
export function LoadingSpinner({ className }) {
  return (
    <div
      className={cn(
        'h-10 w-10 animate-spin rounded-full border-4 border-border border-t-primary',
        className
      )}
    />
  );
}
