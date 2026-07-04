import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  login as mintSession,
  failureRate,
  BAD_RELEASE_THRESHOLD,
  type AppVersionCount,
  type BinaryRelease,
  type ChannelSummary,
  type Deployment,
  type DeviceRow,
  type Project,
  type UpdateHealthRow,
  type UpdateListItem,
} from './api';
import { useAuth, useToken } from './auth';
import {
  ConfirmRollbackDialog,
  Layout,
  Stat,
  StatusBadge,
  formatBytes,
  formatWhen,
} from './components';

/** Poll-based data hook: release ops wants fresh numbers without reloads. */
function usePolling<T>(
  load: () => Promise<T>,
  intervalMs = 5000,
): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      load().then(
        (result) => {
          if (!cancelled) {
            setData(result);
            setError(null);
          }
        },
        (loadError: unknown) => {
          if (!cancelled) setError(String(loadError));
        },
      );
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [load, intervalMs, nonce]);
  return { data, error, reload: () => setNonce((n) => n + 1) };
}

export function LoginPage() {
  const { login } = useAuth();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="login-box panel">
      <h1>electron-ota dashboard</h1>
      <p className="muted">
        Paste an API token — the admin token from your server environment, or a project token minted
        via <code>POST /api/v1/projects/&lt;slug&gt;/tokens</code>.
      </p>
      <input
        type="password"
        placeholder="Bearer token"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        data-testid="token-input"
      />
      {error && <p className="error">{error}</p>}
      <button
        data-testid="login-button"
        disabled={value.trim().length === 0}
        onClick={() => {
          // Exchange the pasted admin/API token for a short-lived session
          // token; only that session token is ever persisted (sessionStorage).
          mintSession(value.trim()).then(
            (sessionToken) => login(sessionToken),
            (loginError: unknown) => setError(String(loginError)),
          );
        }}
      >
        Sign in
      </button>
    </div>
  );
}

export function ProjectsPage() {
  const token = useToken();
  const load = useCallback(() => api.projects(token), [token]);
  const { data, error } = usePolling(load, 15000);
  return (
    <Layout>
      <h1>Projects</h1>
      {error && <p className="error">{error}</p>}
      <div className="panel">
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>Name</th>
            </tr>
          </thead>
          <tbody>
            {(data?.projects ?? []).map((project: Project) => (
              <tr key={project.slug}>
                <td>
                  <Link to={`/projects/${project.slug}`} data-testid={`project-${project.slug}`}>
                    {project.slug}
                  </Link>
                </td>
                <td>{project.name}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data && data.projects.length === 0 && <p className="muted">No projects yet.</p>}
      </div>
    </Layout>
  );
}

export function ProjectPage() {
  const token = useToken();
  const { project = '' } = useParams();
  const loadChannels = useCallback(() => api.channels(token, project), [token, project]);
  const loadUpdates = useCallback(() => api.updates(token, project), [token, project]);
  const loadHealth = useCallback(() => api.health(token, project), [token, project]);
  const loadBinaries = useCallback(() => api.binaryReleases(token, project), [token, project]);
  const loadAppVersions = useCallback(() => api.appVersions(token, project), [token, project]);
  const channels = usePolling(loadChannels);
  const updates = usePolling(loadUpdates);
  const health = usePolling(loadHealth);
  const binaries = usePolling(loadBinaries, 15000);
  const appVersions = usePolling(loadAppVersions, 15000);

  const updatesById = new Map<string, UpdateListItem>(
    (updates.data?.updates ?? []).map((update) => [update.updateId, update]),
  );
  // PRIMARY signal: windowed per-device failure rate — one crash-looping
  // device counts once. All-time event counters ride along as detail.
  const failing = (health.data?.health ?? [])
    .filter((row) => row.failureRate !== null && row.failureRate > 0)
    .sort((a, b) => (b.failureRate ?? 0) - (a.failureRate ?? 0));
  const windowDays = health.data?.windowDays ?? 7;
  // Signature verification failures are the fleet's tamper/misconfig alarm —
  // ANY device reporting one deserves a red banner, not a table footnote.
  const verifyFailing = (health.data?.health ?? []).filter((row) => row.devicesVerifyFailed > 0);

  return (
    <Layout>
      <h1>{project}</h1>
      {channels.error && <p className="error">{channels.error}</p>}
      <div className="panel">
        <h2>Channels</h2>
        <table>
          <thead>
            <tr>
              <th>Channel</th>
              <th>Active deployment</th>
              <th>Rollout</th>
              <th>Devices</th>
            </tr>
          </thead>
          <tbody>
            {(channels.data?.channels ?? []).map((channel: ChannelSummary) => (
              <tr key={channel.channel}>
                <td>
                  <Link
                    to={`/projects/${project}/channels/${channel.channel}`}
                    data-testid={`channel-${channel.channel}`}
                  >
                    {channel.channel}
                  </Link>
                </td>
                <td>
                  {channel.active.map((deployment) => (
                    <div key={deployment.id}>
                      <code>{deployment.updateId ?? 'rollback-to-embedded'}</code>{' '}
                      <span className="muted">({deployment.runtimeVersion})</span>
                    </div>
                  ))}
                </td>
                <td>{channel.active.map((d) => `${d.rolloutPercentage}%`).join(', ')}</td>
                <td>{channel.devices}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {channels.data && channels.data.channels.length === 0 && (
          <p className="muted">Nothing deployed yet — publish with the CLI.</p>
        )}
      </div>

      {verifyFailing.length > 0 && (
        <div className="panel" data-testid="verify-failures">
          <h2>
            ⚠ Signature verification failures <span className="rate-bad">(last {windowDays}d)</span>
          </h2>
          <p className="error">
            Devices rejected update signatures — a tampered bundle, a wrong key, or a broken publish
            pipeline. Investigate before shipping anything else.
          </p>
          <table>
            <thead>
              <tr>
                <th>Update</th>
                <th>Devices affected</th>
              </tr>
            </thead>
            <tbody>
              {verifyFailing.map((row) => (
                <tr key={row.updateId}>
                  <td>
                    <Link to={`/projects/${project}/updates/${row.updateId}`}>
                      <code>{row.updateId}</code>
                    </Link>
                  </td>
                  <td className="rate-bad">{row.devicesVerifyFailed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="panel">
        <h2>
          Failing updates <span className="muted">(devices failing, last {windowDays}d)</span>
        </h2>
        {failing.length === 0 ? (
          <p className="muted" data-testid="no-failures">
            No failing devices reported in the last {windowDays} days.
          </p>
        ) : (
          <table data-testid="failing-updates">
            <thead>
              <tr>
                <th>Update</th>
                <th>Device failure rate ({windowDays}d)</th>
                <th>Devices failed</th>
                <th>Devices promoted</th>
                <th>Verify failures (devices)</th>
                <th className="muted">All-time events</th>
              </tr>
            </thead>
            <tbody>
              {failing.map((row) => {
                const stats = updatesById.get(row.updateId)?.stats ?? null;
                const rate = row.failureRate ?? 0;
                return (
                  <tr key={row.updateId}>
                    <td>
                      <Link to={`/projects/${project}/updates/${row.updateId}`}>
                        <code>{row.updateId}</code>
                      </Link>
                      {rate > BAD_RELEASE_THRESHOLD && (
                        <span className="badge rolled_back">bad</span>
                      )}
                    </td>
                    <td className={rate > BAD_RELEASE_THRESHOLD ? 'rate-bad' : ''}>
                      {(rate * 100).toFixed(0)}%
                    </td>
                    <td>{row.devicesFailed}</td>
                    <td>{row.devicesPromoted}</td>
                    <td className={row.devicesVerifyFailed > 0 ? 'rate-bad' : ''}>
                      {row.devicesVerifyFailed}
                    </td>
                    <td className="muted">
                      {stats
                        ? `${stats.bootFailures} boot failures · ${stats.rollbacks} rollbacks`
                        : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="panel">
        <h2>Binary releases</h2>
        {(binaries.data?.releases ?? []).length === 0 ? (
          <p className="muted">
            None registered — <code>electron-ota release-binary</code> records which installer
            unlocks which runtime line.
          </p>
        ) : (
          <table data-testid="binary-releases">
            <thead>
              <tr>
                <th>App version</th>
                <th>Channel</th>
                <th>Platform</th>
                <th>Runtime</th>
                <th>Released</th>
              </tr>
            </thead>
            <tbody>
              {(binaries.data?.releases ?? []).map((release: BinaryRelease) => (
                <tr key={release.id}>
                  <td>
                    <a href={release.installerUrl} target="_blank" rel="noreferrer">
                      <strong>{release.appVersion}</strong>
                    </a>
                  </td>
                  <td>{release.channel}</td>
                  <td>
                    {release.platform}/{release.arch}
                  </td>
                  <td>
                    <code>{release.runtimeVersion}</code>
                  </td>
                  <td className="muted">{formatWhen(release.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="panel">
        <h2>
          Shell version adoption <span className="muted">(installed binaries checking in)</span>
        </h2>
        {(appVersions.data?.appVersions ?? []).length === 0 ? (
          <p className="muted">No devices have checked in yet.</p>
        ) : (
          <table data-testid="app-versions">
            <thead>
              <tr>
                <th>App version</th>
                <th>Devices</th>
              </tr>
            </thead>
            <tbody>
              {(appVersions.data?.appVersions ?? []).map((row: AppVersionCount) => (
                <tr key={row.appVersion ?? '(unknown)'}>
                  <td>{row.appVersion ?? <span className="muted">unknown</span>}</td>
                  <td>{row.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Layout>
  );
}

export function ChannelPage() {
  const token = useToken();
  const { project = '', channel = '' } = useParams();
  const load = useCallback(
    () => api.deployments(token, project, channel),
    [token, project, channel],
  );
  const { data, error, reload } = usePolling(load);
  const [rollbackTarget, setRollbackTarget] = useState<Deployment | null>(null);
  const [sliderValue, setSliderValue] = useState<Record<number, number>>({});

  const active = (data?.deployments ?? []).filter((d) => d.status === 'active');
  const history = data?.deployments ?? [];

  return (
    <Layout>
      <h1>
        {channel} <span className="muted">channel</span>
      </h1>
      {error && <p className="error">{error}</p>}

      {active.map((deployment) => {
        const value = sliderValue[deployment.id] ?? deployment.rolloutPercentage;
        return (
          <div
            className="panel"
            key={deployment.id}
            data-testid={`active-${deployment.runtimeVersion}`}
          >
            <h2>
              Active — {deployment.runtimeVersion} <StatusBadge status="active" />
            </h2>
            <p>
              {deployment.updateId ? (
                <Link to={`/projects/${project}/updates/${deployment.updateId}`}>
                  <code data-testid="active-update-id">{deployment.updateId}</code>
                </Link>
              ) : (
                <span className="badge directive">rollback-to-embedded directive</span>
              )}
              <span className="muted"> · deployed {formatWhen(deployment.createdAt)}</span>
            </p>
            <div className="rollout-row">
              <span className="muted">Rollout</span>
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={value}
                data-testid="rollout-slider"
                onChange={(event) =>
                  setSliderValue({ ...sliderValue, [deployment.id]: Number(event.target.value) })
                }
              />
              <strong data-testid="rollout-value">{value}%</strong>
              <button
                disabled={value === deployment.rolloutPercentage}
                data-testid="rollout-apply"
                onClick={() => {
                  void api.setRollout(token, project, deployment.id, value).then(reload);
                }}
              >
                Apply
              </button>
              <button
                className="danger"
                data-testid="rollback-button"
                onClick={() => setRollbackTarget(deployment)}
              >
                Roll back…
              </button>
            </div>
          </div>
        );
      })}
      {active.length === 0 && (
        <div className="panel">
          <p className="muted">No active deployment on this channel.</p>
        </div>
      )}

      <div className="panel">
        <h2>Deployment history</h2>
        <div className="timeline" data-testid="history">
          {history.map((deployment) => (
            <div className="entry" key={deployment.id}>
              <span className="when">{formatWhen(deployment.createdAt)}</span>
              <StatusBadge status={deployment.status} />
              <span>
                {deployment.action} <code>{deployment.updateId ?? 'embedded'}</code>
                <span className="muted">
                  {' '}
                  ({deployment.runtimeVersion}, {deployment.rolloutPercentage}%)
                </span>
                {deployment.reason && <span className="muted"> — “{deployment.reason}”</span>}
                {deployment.createdBy && (
                  <span className="muted"> · by {deployment.createdBy}</span>
                )}
              </span>
            </div>
          ))}
        </div>
      </div>

      {rollbackTarget && (
        <ConfirmRollbackDialog
          title={`Roll back ${channel} (${rollbackTarget.runtimeVersion})?`}
          description="Devices return to the previous update on this channel. Devices that already staged the bad update discard it on next launch. Rolling back to the embedded bundle requires a signed directive — use the CLI for that."
          onCancel={() => setRollbackTarget(null)}
          onConfirm={async (reason) => {
            await api.rollback(token, project, {
              channel,
              runtimeVersion: rollbackTarget.runtimeVersion,
              reason,
            });
            setRollbackTarget(null);
            reload();
          }}
        />
      )}
    </Layout>
  );
}

export function UpdateDetailPage() {
  const token = useToken();
  const { project = '', updateId = '' } = useParams();
  const load = useCallback(
    () => api.updateDetail(token, project, updateId),
    [token, project, updateId],
  );
  const loadHealth = useCallback(() => api.health(token, project), [token, project]);
  const { data, error } = usePolling(load);
  const healthData = usePolling(loadHealth);
  const health: UpdateHealthRow | null =
    healthData.data?.health.find((row) => row.updateId === updateId) ?? null;
  const windowDays = healthData.data?.windowDays ?? 7;
  // PRIMARY: windowed per-device rate; all-time event rate is the fallback
  // detail when the window is empty.
  const windowedRate = health?.failureRate ?? null;
  const allTimeRate = data ? failureRate(data.stats) : null;
  const verifyFailedDevices = health?.devicesVerifyFailed ?? 0;

  return (
    <Layout>
      <h1>
        <code>{updateId}</code>
      </h1>
      {error && <p className="error">{error}</p>}
      {(verifyFailedDevices > 0 || (data?.stats?.verifyFailures ?? 0) > 0) && (
        <div className="panel" data-testid="verify-failure-alarm">
          <p className="error">
            ⚠ {verifyFailedDevices > 0 ? `${verifyFailedDevices} device(s)` : 'Devices'} rejected
            this update's signature
            {verifyFailedDevices > 0 ? ` in the last ${windowDays} days` : ''} (
            {data?.stats?.verifyFailures ?? 0} verify failures all-time). A tampered bundle, wrong
            key, or broken publish pipeline — investigate now.
          </p>
        </div>
      )}
      {data && (
        <>
          <div className="panel">
            <p>
              <strong>{data.rendererVersion}</strong>
              <span className="muted">
                {' '}
                · published to {data.channel} · {(data.runtimeVersions ?? []).join(', ')} ·{' '}
                {formatBytes(data.size)} · {formatWhen(data.createdAt)}
              </span>
            </p>
            <div className="stat-grid">
              <Stat
                label="adoption"
                value={`${data.adoption.devices}/${data.adoption.totalDevices}`}
              />
              {windowedRate !== null && (
                <Stat
                  label={`device failure rate (${windowDays}d)`}
                  value={`${(windowedRate * 100).toFixed(0)}%`}
                  tone={windowedRate > BAD_RELEASE_THRESHOLD ? 'bad' : 'ok'}
                />
              )}
              {health && (
                <Stat
                  label={`devices failed (${windowDays}d)`}
                  value={health.devicesFailed}
                  tone={health.devicesFailed > 0 ? 'bad' : 'ok'}
                />
              )}
              <Stat
                label="verify failures"
                value={data.stats?.verifyFailures ?? 0}
                tone={(data.stats?.verifyFailures ?? 0) > 0 ? 'bad' : 'ok'}
              />
              <Stat label="downloads" value={data.stats?.downloads ?? 0} />
              <Stat label="promoted" value={data.stats?.promoted ?? 0} />
              <Stat label="healthy" value={data.stats?.healthOk ?? 0} tone="ok" />
              <Stat
                label="boot failures (all-time)"
                value={data.stats?.bootFailures ?? 0}
                tone={(data.stats?.bootFailures ?? 0) > 0 ? 'bad' : undefined}
              />
              <Stat label="rollbacks" value={data.stats?.rollbacks ?? 0} />
              {windowedRate === null && allTimeRate !== null && (
                <Stat
                  label="failure rate (all-time events)"
                  value={`${(allTimeRate * 100).toFixed(0)}%`}
                  tone={allTimeRate > BAD_RELEASE_THRESHOLD ? 'bad' : 'ok'}
                />
              )}
            </div>
          </div>
          <div className="panel">
            <h2>Devices on this update</h2>
            <table>
              <thead>
                <tr>
                  <th>Platform</th>
                  <th>Arch</th>
                  <th>App version</th>
                  <th>Devices</th>
                </tr>
              </thead>
              <tbody>
                {data.breakdown.map((row, index) => (
                  <tr key={index}>
                    <td>{row.platform ?? '—'}</td>
                    <td>{row.arch ?? '—'}</td>
                    <td>{row.appVersion ?? '—'}</td>
                    <td>{row.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.breakdown.length === 0 && (
              <p className="muted">No devices are running this update.</p>
            )}
          </div>
        </>
      )}
    </Layout>
  );
}

export function DevicesPage() {
  const token = useToken();
  const { project = '' } = useParams();
  const [channel, setChannel] = useState('');
  const load = useCallback(
    () => api.devices(token, project, channel || undefined),
    [token, project, channel],
  );
  const { data, error } = usePolling(load, 10000);

  return (
    <Layout>
      <h1>Devices</h1>
      {error && <p className="error">{error}</p>}
      <div className="panel">
        <p>
          <input
            placeholder="filter by channel…"
            value={channel}
            onChange={(event) => setChannel(event.target.value)}
          />
        </p>
        <table>
          <thead>
            <tr>
              <th>Device</th>
              <th>Channel</th>
              <th>Platform</th>
              <th>App</th>
              <th>Runtime</th>
              <th>Current update</th>
              <th>Last seen</th>
            </tr>
          </thead>
          <tbody>
            {(data?.devices ?? []).map((device: DeviceRow) => (
              <tr key={device.deviceId}>
                <td>
                  <code>{device.deviceId.slice(0, 13)}…</code>
                </td>
                <td>{device.channel}</td>
                <td>
                  {device.platform}/{device.arch}
                </td>
                <td>{device.appVersion}</td>
                <td>{device.runtimeVersion}</td>
                <td>
                  {device.currentUpdateId ? (
                    <code>{device.currentUpdateId}</code>
                  ) : (
                    <span className="muted">embedded</span>
                  )}
                </td>
                <td className="muted">{formatWhen(device.lastSeenAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data && data.devices.length === 0 && (
          <p className="muted">No devices have checked in yet.</p>
        )}
      </div>
    </Layout>
  );
}

export function useNavigateToFirstProject(): void {
  const token = useToken();
  const navigate = useNavigate();
  useEffect(() => {
    void api.projects(token).then(({ projects }) => {
      if (projects.length === 1 && projects[0])
        navigate(`/projects/${projects[0].slug}`, { replace: true });
    });
  }, [token, navigate]);
}
