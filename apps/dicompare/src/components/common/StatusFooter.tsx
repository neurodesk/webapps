import { useEffect, useRef, useState } from 'react';
import { usePyodide } from '../../contexts/PyodideContext';
import { useProcessing } from '../../contexts/ProcessingContext';
import { formatMemoryError, isMemoryErrorMessage } from '@neurodesk/webapp-components/ui';
import {
  clearRecoveryNotice,
  clearStatusNote,
  LogEntry,
  useActivity,
  useRecoveryNotice,
  useStatusNote,
  useTechnicalLog,
} from '../../utils/technicalLog';

function newestError(entries: LogEntry[]): LogEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].level === 'error') return entries[index];
  }
  return null;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

interface FooterState {
  message: string;
  progress: number | null;
  running: boolean;
  error: boolean;
}

/**
 * Shared status footer: the current operation, elapsed time while running,
 * a native progress bar and a cancel button. dicompare's Pyodide start-up,
 * DICOM analysis and validation cannot be interrupted, so the cancel button
 * stays hidden.
 */
export default function StatusFooter() {
  const { status: pyodide } = usePyodide();
  const { isProcessing, processingProgress } = useProcessing();
  return <ActivityStatusFooter pyodide={pyodide} isProcessing={isProcessing} processingProgress={processingProgress} />;
}

type ActivityStatusFooterProps = {
  position?: 'sticky' | 'fixed';
  pyodide?: ReturnType<typeof usePyodide>['status'];
  isProcessing?: boolean;
  processingProgress?: ReturnType<typeof useProcessing>['processingProgress'];
};

export function ActivityStatusFooter({ pyodide, isProcessing = false, processingProgress, position = 'sticky' }: ActivityStatusFooterProps) {
  const activity = useActivity();
  const entries = useTechnicalLog();
  const recoveryNotice = useRecoveryNotice();
  const statusNote = useStatusNote();
  const [now, setNow] = useState(() => Date.now());
  const startedAt = useRef<number | null>(null);
  const lastIdleLogId = useRef(0);
  const processingFloor = useRef(0);
  const wasProcessing = useRef(false);
  const prevProcessingEffect = useRef(false);
  const text = useRef<HTMLSpanElement>(null);

  if (isProcessing && !wasProcessing.current) {
    processingFloor.current = lastIdleLogId.current;
  }
  wasProcessing.current = isProcessing;

  const workflowRunning = isProcessing || activity.label !== null;
  const running = Boolean(pyodide?.isLoading) || workflowRunning;
  const effectiveFloor = Math.max(processingFloor.current, activity.logFloorId);
  // The newest error stays visible until the next user workflow starts;
  // automatic Pyodide startup must not swallow pre-ready recovery notices, and
  // errors logged synchronously right after beginActivity/isProcessing stay visible.
  const candidate = newestError(entries);
  const lastError = candidate && candidate.id > effectiveFloor ? candidate : null;

  useEffect(() => {
    if (isProcessing && !prevProcessingEffect.current) {
      clearStatusNote();
    }
    prevProcessingEffect.current = isProcessing;
  }, [isProcessing]);

  useEffect(() => {
    if (!workflowRunning) {
      lastIdleLogId.current = entries.length ? entries[entries.length - 1].id : lastIdleLogId.current;
      return;
    }
    clearRecoveryNotice();
  }, [workflowRunning, entries]);

  useEffect(() => {
    if (!running) {
      startedAt.current = null;
      return undefined;
    }
    startedAt.current = Date.now();
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const activeProgress = isProcessing
    ? (processingProgress ? processingProgress.percentage / 100 : null)
    : activity.progress;

  let state: FooterState;
  if (workflowRunning && lastError) {
    // Keep live errors (such as uncaught OOMs) visible while progress and elapsed continue.
    state = { message: lastError.message, progress: activeProgress, running: true, error: true };
  } else if (isProcessing) {
    state = {
      message: processingProgress?.currentOperation || 'Processing files…',
      progress: processingProgress ? processingProgress.percentage / 100 : null,
      running: true,
      error: false,
    };
  } else if (activity.label) {
    state = { message: `${activity.label}…`, progress: activity.progress, running: true, error: false };
  } else if (pyodide?.isLoading) {
    state = {
      message: `Preparing analysis engine · ${Math.round(pyodide.progress)}%`,
      progress: pyodide.progress / 100,
      running: true,
      error: false,
    };
  } else if (lastError) {
    state = { message: lastError.message, progress: 0, running: false, error: true };
  } else if (recoveryNotice) {
    state = { message: recoveryNotice, progress: 0, running: false, error: true };
  } else if (pyodide?.error) {
    const memoryError = isMemoryErrorMessage(pyodide.error) ? formatMemoryError(pyodide.error) : null;
    state = {
      message: memoryError ? memoryError.status : `Analysis engine unavailable: ${pyodide.error}`,
      progress: 0,
      running: false,
      error: true,
    };
  } else if (statusNote) {
    state = {
      message: statusNote,
      progress: 0,
      running: false,
      error: false,
    };
  } else {
    state = {
      message: pyodide ? (pyodide.isReady ? 'Ready · load DICOMs, a protocol or a schema' : 'Starting…') : 'Ready',
      progress: 0,
      running: false,
      error: false,
    };
  }

  const elapsed = running && startedAt.current !== null ? formatElapsed(now - startedAt.current) : '';
  useEffect(() => {
    text.current?.classList.toggle('error', state.error);
  });

  const progressValue = state.progress === null ? undefined : Math.max(0, Math.min(1, state.progress));

  return (
    <footer id="status" className={`nd-imaging-status ${position === 'fixed' ? 'fixed inset-x-0' : 'sticky'} bottom-0 z-40`}>
      <span className="nd-status-label">Status</span>
      <span
        id="statusText"
        ref={text}
        className="nd-status-text"
        role="status"
        aria-live="polite"
      >
        {state.message}
      </span>
      <span id="elapsed" className="nd-status-elapsed">{elapsed}</span>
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
