import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';

import { logout as revokeSession } from './api';
import { useAuth } from './auth';

export function Layout({ children }: { children: ReactNode }) {
  const { token, logout } = useAuth();
  const { project } = useParams();
  const signOut = () => {
    if (token) void revokeSession(token);
    logout();
  };
  return (
    <div className="layout">
      <div className="topbar">
        <span className="brand">
          <Link to="/">electron-ota</Link>
        </span>
        {project && (
          <>
            <span className="muted">/</span>
            <Link to={`/projects/${project}`}>{project}</Link>
            <Link to={`/projects/${project}/updates`}>updates</Link>
            <Link to={`/projects/${project}/devices`}>devices</Link>
          </>
        )}
        <span className="spacer" />
        <button className="ghost" onClick={signOut}>
          sign out
        </button>
      </div>
      {children}
    </div>
  );
}

export function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: ReactNode;
  tone?: 'ok' | 'bad';
}) {
  return (
    <div className="stat">
      <div className={`value ${tone === 'bad' ? 'rate-bad' : tone === 'ok' ? 'rate-ok' : ''}`}>
        {value}
      </div>
      <div className="label">{label}</div>
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge ${status}`}>{status.replace('_', ' ')}</span>;
}

/**
 * The rollback confirmation dialog: destructive-ish action, so it demands an
 * explicit reason (recorded in the immutable deployment history).
 */
export function ConfirmRollbackDialog({
  title,
  description,
  onConfirm,
  onCancel,
}: {
  title: string;
  description: string;
  onConfirm: (reason: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="dialog-backdrop" onClick={onCancel}>
      <div className="dialog" onClick={(event) => event.stopPropagation()}>
        <h3>{title}</h3>
        <p className="muted">{description}</p>
        <input
          autoFocus
          placeholder="Reason (required — recorded in history)"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          data-testid="rollback-reason"
        />
        {error && <p className="error">{error}</p>}
        <div className="actions">
          <button className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button
            className="danger"
            disabled={reason.trim().length === 0 || busy}
            data-testid="rollback-confirm"
            onClick={() => {
              setBusy(true);
              setError(null);
              onConfirm(reason.trim()).catch((confirmError: unknown) => {
                setError(String(confirmError));
                setBusy(false);
              });
            }}
          >
            Roll back
          </button>
        </div>
      </div>
    </div>
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString();
}
