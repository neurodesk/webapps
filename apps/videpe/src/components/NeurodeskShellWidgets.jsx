import { useEffect, useRef, useState } from 'react';
import { createConsole, createExampleSelector } from '@neurodesk/webapp-components/ui';
import examples from '../../examples.json';
import { clearLog, log, setStatus, useStatus, useTechnicalLog } from '@/utils/technicalLog';

function formatElapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * Shared collapsed technical log below the workspace split pane.
 */
export function TechnicalLog() {
  const hostRef = useRef(null);
  const consoleRef = useRef(null);
  const lastIdRef = useRef(0);
  const entries = useTechnicalLog();

  useEffect(() => {
    const consoleEl = createConsole({
      id: 'technicalLog',
      title: 'Technical log',
      resizable: true,
    });
    consoleRef.current = consoleEl;
    hostRef.current?.append(consoleEl);
    const clearBtn = consoleEl.querySelector('#technicalLogClear');
    const onClear = () => clearLog();
    clearBtn?.addEventListener('click', onClear);
    return () => {
      clearBtn?.removeEventListener('click', onClear);
      consoleEl.remove();
      consoleRef.current = null;
      lastIdRef.current = 0;
    };
  }, []);

  useEffect(() => {
    const consoleEl = consoleRef.current;
    if (!consoleEl) return;
    for (const entry of entries) {
      if (entry.id <= lastIdRef.current) continue;
      consoleEl.log(entry.message, entry.level);
      lastIdRef.current = entry.id;
    }
  }, [entries]);

  return <div ref={hostRef} className="shrink-0 videpe-technical-log" />;
}

/**
 * Shared bottom status bar required across all Neurodesk webapps.
 */
export function StatusFooter({ isLoading = false }) {
  const status = useStatus();
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const textRef = useRef(null);

  const running = status.running || isLoading;

  useEffect(() => {
    if (!running) {
      return undefined;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => {
      window.clearInterval(timer);
      setElapsedSeconds(0);
    };
  }, [running]);

  useEffect(() => {
    textRef.current?.classList.toggle('error', Boolean(status.error));
  }, [status.error]);

  const elapsed = running ? formatElapsed(elapsedSeconds * 1000) : '';
  const progressValue =
    running && status.progress === null
      ? undefined
      : Math.max(0, Math.min(1, status.progress ?? (running ? 0 : 0)));

  return (
    <footer id="status" className="nd-imaging-status shrink-0">
      <span className="nd-status-label">Status</span>
      <span
        id="statusText"
        ref={textRef}
        className="nd-status-text"
        role="status"
        aria-live="polite"
      >
        {status.message}
      </span>
      <span id="elapsed" className="nd-status-elapsed">
        {elapsed}
      </span>
      <progress id="progress" max={1} value={progressValue} aria-label="Progress" />
      <button
        id="cancelButton"
        type="button"
        className="nd-btn-cancel"
        title="Cancel"
        aria-label="Cancel"
        hidden
      >
        ×
      </button>
    </footer>
  );
}

/**
 * Shared example & file selector mounted inside the workspace toolbar.
 * Its `scopeRef` points to the workspace root containing the file drop zones so
 * replacement uploads and `audit:interfaces` find the classified `<input type="file">`.
 */
export function ExampleInput({ scopeRef, onLoadExample, disabled = false }) {
  const hostRef = useRef(null);
  const selectorRef = useRef(null);
  const onLoadRef = useRef(onLoadExample);

  useEffect(() => {
    onLoadRef.current = onLoadExample;
  }, [onLoadExample]);

  useEffect(() => {
    const control = createExampleSelector({
      scope: scopeRef?.current ?? hostRef.current?.parentElement ?? undefined,
      examples,
      onStatus(text, isError) {
        if (!text) return;
        log(text, isError ? 'error' : 'info');
        setStatus({
          message: text,
          error: Boolean(isError),
          running: false,
          progress: isError ? 0 : 1,
        });
      },
      async onLoad(example, context) {
        await onLoadRef.current(example, context);
      },
    });
    selectorRef.current = control;
    hostRef.current?.append(control);
    return () => {
      control.destroy();
      selectorRef.current = null;
    };
  }, [scopeRef]);

  useEffect(() => {
    selectorRef.current?.setDisabled(Boolean(disabled));
  }, [disabled]);

  return <div ref={hostRef} className="videpe-example-input" />;
}
