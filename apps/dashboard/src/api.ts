/** Typed client for the cloud-api management + dashboard-data endpoints. */

export interface Project {
  id: number;
  slug: string;
  name: string;
}

export interface Deployment {
  id: number;
  channel: string;
  runtimeVersion: string;
  updateId: string | null;
  rolloutPercentage: number;
  status: 'active' | 'superseded' | 'rolled_back';
  action: string;
  reason: string | null;
  createdBy: string | null;
  createdAt: string;
  supersededAt: string | null;
}

export interface ChannelSummary {
  channel: string;
  devices: number;
  active: Deployment[];
}

export interface UpdateStatsRow {
  downloads: number;
  staged: number;
  promoted: number;
  healthOk: number;
  bootFailures: number;
  rollbacks: number;
}

export interface UpdateListItem {
  updateId: string;
  rendererVersion: string | null;
  channel: string | null;
  runtimeVersions: string[] | null;
  size: number;
  status: string;
  createdAt: string;
  stats: UpdateStatsRow | null;
}

export interface UpdateDetail extends UpdateListItem {
  sha256: string;
  adoption: { devices: number; totalDevices: number };
  breakdown: {
    platform: string | null;
    arch: string | null;
    appVersion: string | null;
    count: number;
  }[];
}

export interface DeviceRow {
  deviceId: string;
  platform: string | null;
  arch: string | null;
  appVersion: string | null;
  runtimeVersion: string | null;
  channel: string | null;
  currentUpdateId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(token: string, method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const json: unknown = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      (json as { error?: string } | null)?.error ?? `HTTP ${response.status}`,
    );
  }
  return json as T;
}

export const api = {
  projects: (token: string) => request<{ projects: Project[] }>(token, 'GET', '/api/v1/projects'),
  channels: (token: string, project: string) =>
    request<{ channels: ChannelSummary[] }>(token, 'GET', `/api/v1/projects/${project}/channels`),
  deployments: (token: string, project: string, channel: string) =>
    request<{ deployments: Deployment[] }>(
      token,
      'GET',
      `/api/v1/projects/${project}/channels/${channel}/deployments`,
    ),
  updates: (token: string, project: string) =>
    request<{ updates: UpdateListItem[] }>(token, 'GET', `/api/v1/projects/${project}/updates`),
  updateDetail: (token: string, project: string, updateId: string) =>
    request<UpdateDetail>(token, 'GET', `/api/v1/projects/${project}/updates/${updateId}`),
  devices: (token: string, project: string, channel?: string) =>
    request<{ devices: DeviceRow[] }>(
      token,
      'GET',
      `/api/v1/projects/${project}/devices${channel ? `?channel=${encodeURIComponent(channel)}` : ''}`,
    ),
  setRollout: (token: string, project: string, deploymentId: number, rolloutPercentage: number) =>
    request<Deployment>(token, 'PATCH', `/api/v1/projects/${project}/deployments/${deploymentId}`, {
      rolloutPercentage,
    }),
  rollback: (
    token: string,
    project: string,
    body: { channel: string; runtimeVersion: string; toUpdateId?: string; reason: string },
  ) => request<Deployment>(token, 'POST', `/api/v1/projects/${project}/rollback`, body),
  promote: (
    token: string,
    project: string,
    body: { updateId: string; channel: string; rolloutPercentage: number },
  ) =>
    request<{ deployments: Deployment[] }>(
      token,
      'POST',
      `/api/v1/projects/${project}/deployments`,
      body,
    ),
};

/** boot_failures / (promoted + boot_failures) — the fleet-health signal. */
export function failureRate(stats: UpdateStatsRow | null): number | null {
  if (!stats) return null;
  const total = stats.promoted + stats.bootFailures;
  return total === 0 ? null : stats.bootFailures / total;
}
