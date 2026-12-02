import { dismissUpdate, useUpdateReady } from './pwa'

/**
 * "A newer build is ready" notice. Non-blocking and never automatic: nothing reloads until
 * the reader taps. The live region is always mounted (only its contents come and go) so
 * screen readers announce the notice when it appears.
 */
export function UpdateToast() {
  const ready = useUpdateReady()
  return (
    <div className="update-toast-region" role="status" aria-live="polite">
      {ready && (
        <div className="update-toast">
          <button type="button" className="update-toast__action" onClick={() => window.location.reload()}>
            Updated — tap to reload
          </button>
          <button
            type="button"
            className="update-toast__dismiss"
            onClick={dismissUpdate}
            aria-label="Dismiss update notice"
          >
            ×
          </button>
        </div>
      )}
    </div>
  )
}
