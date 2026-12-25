import { getToken, clearAuth } from "./token";
import type {
  Announcement,
  ArtworkItem,
  ChatMessage,
  PushOverview,
  PushSend,
  RecorderStatus,
  RecordingItem,
  RecordingStorageStats,
  AnalyticsPeriod,
  DeviceRow,
  HourlyRow,
  ListenersReport,
  LiveAnalytics,
  MonthlyRow,
  RegionalRow,
  TrackReportRow,
  Episode,
  LiveAccess,
  Playlist,
  PlaylistDetail,
  ScheduleNow,
  ScheduleSlot,
  Show,
  StaffUser,
  StationSettings,
  PlayoutStatus,
  MusicDeck,
  PlayingJingle,
  DeckAction,
  QueueItem,
  QueueState,
  StudioMode,
  StudioSession,
  StudioState,
  Track,
  TrackListResponse,
  TrackType,
  WaveformJson,
} from "./types";

// REST client for the control-plane API. All paths are same-origin (proxied by
// Next rewrites in next.config.mjs), so no CORS. Operator routes send the JWT
// as a Bearer token; a 401 clears local auth so the guard bounces to /login.

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;

function buildQuery(query?: Query): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  query?: Query;
  auth?: boolean;
  // When body is FormData we must not set Content-Type (browser sets boundary).
  formData?: FormData;
  signal?: AbortSignal;
}

function handleAuthError(status: number, body: unknown, token: string | null) {
  const revoked = status === 403 && body && typeof body === "object" &&
    "code" in body && body.code === "SESSION_REVOKED";
  // A slow response from an older login must not sign out the new session.
  if ((status === 401 || revoked) && token && getToken() === token) clearAuth();
}

export async function apiFetch<T>(
  path: string,
  opts: RequestOptions = {}
): Promise<T> {
  const { method = "GET", body, query, auth = true, formData, signal } = opts;
  const headers: Record<string, string> = {};
  const token = auth ? getToken() : null;
  if (token) headers.Authorization = `Bearer ${token}`;

  let payload: BodyInit | undefined;
  if (formData) {
    payload = formData;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  const res = await fetch(`${path}${buildQuery(query)}`, {
    method,
    headers,
    body: payload,
    signal,
  });

  if (!res.ok) {
    const errBody = await safeBody(res);
    handleAuthError(res.status, errBody, token);
    if (res.status === 401) throw new ApiError(401, "Unauthorized", errBody);
    const message =
      (errBody && typeof errBody === "object" && "error" in errBody
        ? String((errBody as { error: unknown }).error)
        : null) || `Request failed (${res.status})`;
    throw new ApiError(res.status, message, errBody);
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

async function safeBody(res: Response): Promise<unknown> {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// --- Auth ------------------------------------------------------------------

// Phase 7: staff login (per-DJ username/password). The token carries the role.
export async function studioLogin(
  username: string,
  password: string
): Promise<string> {
  const data = await apiFetch<{ access_token: string }>("/auth/studio_login", {
    method: "POST",
    auth: false,
    body: { username, password },
  });
  return data.access_token;
}

// --- Library (Phase 1) -----------------------------------------------------

export interface ListTracksParams {
  type?: TrackType;
  q?: string;
  tag?: string;
  artist?: string;
  album?: string;
  playlist?: string;
  page?: number;
  pageSize?: number;
  sort?: string;
  order?: "ASC" | "DESC";
}

export function listTracks(
  params: ListTracksParams = {},
  signal?: AbortSignal
): Promise<TrackListResponse> {
  return apiFetch<TrackListResponse>("/api/v1/library/tracks", {
    query: params as Query,
    signal,
  });
}

export function getTrack(id: string): Promise<Track> {
  return apiFetch<Track>(`/api/v1/library/tracks/${id}`);
}

export function getWaveform(id: string, signal?: AbortSignal): Promise<WaveformJson> {
  return apiFetch<WaveformJson>(`/api/v1/library/tracks/${id}/waveform`, {
    signal,
  });
}

export function uploadTrack(
  formData: FormData,
  onProgress?: (pct: number) => void
): Promise<Track> {
  // Use XHR for upload progress (fetch lacks an upload-progress stream).
  return new Promise<Track>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/v1/library/tracks");
    const token = getToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (onProgress && e.lengthComputable) {
        onProgress(Math.round((e.loaded / e.total) * 100));
      }
    };
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = xhr.responseText;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as Track);
      } else {
        handleAuthError(xhr.status, body, token);
        const message =
          body && typeof body === "object" && "error" in body
            ? String((body as { error: unknown }).error)
            : `Upload failed (${xhr.status})`;
        reject(new ApiError(xhr.status, message, body));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, "Network error during upload"));
    xhr.send(formData);
  });
}

export type TrackPatch = Partial<
  Pick<Track, "title" | "artist" | "album" | "type" | "tags" | "composer" | "genre" | "comment">
> & { year?: number | null };

// The response says whether the audio file's own tags were updated too.
export function updateTrack(
  id: string,
  patch: TrackPatch
): Promise<Track & { fileTags?: { written: boolean; error?: string } }> {
  return apiFetch<Track>(`/api/v1/library/tracks/${id}`, {
    method: "PATCH",
    body: patch,
  });
}

export function deleteTrack(id: string): Promise<{ deleted: boolean; id: string }> {
  return apiFetch(`/api/v1/library/tracks/${id}`, { method: "DELETE" });
}

export type BulkAction = "tag" | "delete" | "addToPlaylist" | "update";

export function bulkTracks(payload: {
  action: BulkAction;
  trackIds: string[];
  tags?: string[];
  playlistId?: string;
  fields?: Partial<{ artist: string; album: string; composer: string; genre: string; year: number | null; type: TrackType }>;
}): Promise<{ action: BulkAction; affected: number; fileErrors?: number }> {
  return apiFetch("/api/v1/library/bulk", { method: "POST", body: payload });
}

// --- Queue (Phase 3) -------------------------------------------------------

export function getQueue(signal?: AbortSignal): Promise<QueueState> {
  return apiFetch<QueueState>("/api/v1/queue", { signal });
}

export function addToQueue(payload: {
  trackId: string;
  position?: number;
  requestedBy?: string;
}): Promise<{ item: QueueItem; queue: QueueState }> {
  return apiFetch("/api/v1/queue", { method: "POST", body: payload });
}

export function reorderQueue(orderedIds: string[]): Promise<QueueState> {
  return apiFetch<QueueState>("/api/v1/queue/reorder", {
    method: "PATCH",
    body: { orderedIds },
  });
}

export function removeFromQueue(id: string): Promise<QueueState> {
  return apiFetch<QueueState>(`/api/v1/queue/${id}`, { method: "DELETE" });
}

// --- Playout / transport (Phase 2/3) --------------------------------------

export function getPlayoutStatus(signal?: AbortSignal): Promise<PlayoutStatus> {
  return apiFetch<PlayoutStatus>("/api/v1/playout/status", { signal });
}

export function getDeck(signal?: AbortSignal): Promise<MusicDeck | null> {
  return apiFetch("/api/v1/playout/deck", { signal });
}

export function getSoundboard(signal?: AbortSignal): Promise<PlayingJingle | null> {
  return apiFetch("/api/v1/playout/soundboard", { signal });
}

export function controlSoundboard(body:
  | { action: "play"; trackId: string; volume: number }
  | { action: "stop"; key: number }
): Promise<PlayingJingle | null> {
  return apiFetch("/api/v1/playout/soundboard", { method: "POST", body });
}

export function controlDeck(key: number, action: DeckAction): Promise<MusicDeck | null> {
  return apiFetch("/api/v1/playout/deck", { method: "POST", body: { key, ...action } });
}

export function skipTrack(): Promise<{ ok: boolean }> {
  return apiFetch("/api/v1/playout/skip", { method: "POST" });
}

export function setAutopilot(enabled: boolean): Promise<{ autopilot: boolean }> {
  return apiFetch("/api/v1/playout/autopilot", {
    method: "POST",
    body: { enabled },
  });
}

export interface NowPlayingPublic {
  album: string | null;
  artist: string | null;
  title: string | null;
  thumb: string | null;
}

export function getNowPlaying(signal?: AbortSignal): Promise<NowPlayingPublic> {
  return apiFetch<NowPlayingPublic>("/playout/nowplaying", {
    auth: false,
    signal,
  });
}

// --- Studio live session (Phase 4) ----------------------------------------

export function getStudioState(signal?: AbortSignal): Promise<StudioState> {
  return apiFetch<StudioState>("/api/v1/studio/session", { signal });
}

export function startStudioSession(payload: {
  mode: StudioMode;
  show?: string;
  dj?: string;
  userId?: string;
}): Promise<StudioSession> {
  return apiFetch<StudioSession>("/api/v1/studio/session/start", {
    method: "POST",
    body: payload,
  });
}

export function stopStudioSession(sessionId: string): Promise<StudioState> {
  return apiFetch<StudioState>("/api/v1/studio/session/stop", {
    method: "POST",
    body: { sessionId },
  });
}

export function setStudioMode(mode: StudioMode, sessionId: string): Promise<StudioState> {
  return apiFetch<StudioState>("/api/v1/studio/session/mode", {
    method: "POST",
    body: { mode, sessionId },
  });
}

export function getLiveAccess(): Promise<LiveAccess> {
  return apiFetch<LiveAccess>("/api/v1/studio/access");
}

// --- Users / guests (Phase 7, admin) ----------------------------------------

export function listUsers(): Promise<{ items: StaffUser[] }> {
  return apiFetch("/api/v1/users");
}

export function createUser(payload: {
  username: string;
  password: string;
  displayName?: string;
  email?: string;
  role: "admin" | "dj";
}): Promise<StaffUser> {
  return apiFetch("/api/v1/users", { method: "POST", body: payload });
}

export function updateUser(
  id: string,
  patch: Partial<{
    displayName: string | null;
    email: string | null;
    role: "admin" | "dj";
    active: boolean;
    password: string;
    accessUntil: string | null;
  }>
): Promise<StaffUser> {
  return apiFetch(`/api/v1/users/${id}`, { method: "PATCH", body: patch });
}

export function deleteUser(id: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/users/${id}`, { method: "DELETE" });
}

export function createGuest(payload: {
  name: string;
  accessFrom: string;
  accessUntil: string;
}): Promise<{ user: StaffUser; token: string }> {
  return apiFetch("/api/v1/users/guest", { method: "POST", body: payload });
}

// --- Shows (Phase 7) --------------------------------------------------------

export interface ShowInput {
  title: string;
  tagline?: string | null;
  color?: string | null;
  playlistId?: string | null;
  hostIds?: string[];
}

export function listShows(): Promise<{ items: Show[] }> {
  return apiFetch("/api/v1/shows");
}

export function createShow(payload: ShowInput): Promise<Show> {
  return apiFetch("/api/v1/shows", { method: "POST", body: payload });
}

export function updateShow(id: string, patch: Partial<ShowInput>): Promise<Show> {
  return apiFetch(`/api/v1/shows/${id}`, { method: "PATCH", body: patch });
}

export function deleteShow(id: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/shows/${id}`, { method: "DELETE" });
}

export function listEpisodes(showId: string): Promise<{ items: Episode[] }> {
  return apiFetch(`/api/v1/shows/${showId}/episodes`);
}

// --- Schedule + settings (Phase 7) ------------------------------------------

export type SlotInput = Partial<
  Pick<
    ScheduleSlot,
    | "autoRecord"
    | "recordBefore"
    | "recordAfter"
    | "title"
    | "showId"
    | "playlistId"
    | "dayOfWeek"
    | "date"
    | "startMinute"
    | "durationMinutes"
    | "shuffle"
    | "color"
  >
>;

export function listSchedule(): Promise<{ items: ScheduleSlot[]; now: ScheduleNow }> {
  return apiFetch("/api/v1/schedule");
}

export function getScheduleNow(): Promise<ScheduleNow> {
  return apiFetch("/api/v1/schedule/now");
}

export function createSlot(payload: SlotInput): Promise<ScheduleSlot> {
  return apiFetch("/api/v1/schedule", { method: "POST", body: payload });
}

export function updateSlot(id: string, patch: SlotInput): Promise<ScheduleSlot> {
  return apiFetch(`/api/v1/schedule/${id}`, { method: "PATCH", body: patch });
}

export function deleteSlot(id: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/schedule/${id}`, { method: "DELETE" });
}

export function getSettings(): Promise<StationSettings> {
  return apiFetch("/api/v1/settings");
}

export function updateSettings(
  patch: Partial<Omit<StationSettings, "autopilot">>
): Promise<StationSettings> {
  return apiFetch("/api/v1/settings", { method: "PATCH", body: patch });
}

// --- Playlists (Phase 1 API, Phase 7 UI) ------------------------------------

export function listPlaylists(): Promise<{ items: (Playlist & { itemCount?: number })[] }> {
  return apiFetch("/api/v1/playlists");
}

export function getPlaylist(id: string): Promise<PlaylistDetail> {
  return apiFetch(`/api/v1/playlists/${id}`);
}

export function createPlaylist(payload: {
  name: string;
  description?: string;
}): Promise<Playlist> {
  return apiFetch("/api/v1/playlists", { method: "POST", body: payload });
}

export function updatePlaylist(
  id: string,
  patch: { name?: string; description?: string | null }
): Promise<Playlist> {
  return apiFetch(`/api/v1/playlists/${id}`, { method: "PATCH", body: patch });
}

export function deletePlaylist(id: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/playlists/${id}`, { method: "DELETE" });
}

export function addPlaylistItem(id: string, trackId: string): Promise<unknown> {
  return apiFetch(`/api/v1/playlists/${id}/items`, {
    method: "POST",
    body: { trackId },
  });
}

export function removePlaylistItem(id: string, itemId: string): Promise<unknown> {
  return apiFetch(`/api/v1/playlists/${id}/items/${itemId}`, { method: "DELETE" });
}

export function reorderPlaylist(id: string, orderedIds: string[]): Promise<unknown> {
  return apiFetch(`/api/v1/playlists/${id}/reorder`, {
    method: "PATCH",
    body: { orderedIds },
  });
}

// --- Analytics (Phase 6) ------------------------------------------------------

export function getLiveAnalytics(): Promise<LiveAnalytics> {
  return apiFetch("/api/v1/analytics/live");
}

export function getListenersReport(period: AnalyticsPeriod, compare?: string): Promise<ListenersReport> {
  return apiFetch("/api/v1/analytics/listeners", { query: { period, compare } });
}

export function getRegional(period: AnalyticsPeriod): Promise<{ items: RegionalRow[] }> {
  return apiFetch("/api/v1/analytics/regional", { query: { period } });
}

export function getHourly(period: AnalyticsPeriod): Promise<{ items: HourlyRow[] }> {
  return apiFetch("/api/v1/analytics/hourly", { query: { period } });
}

export function getDevices(period: AnalyticsPeriod): Promise<{ items: DeviceRow[] }> {
  return apiFetch("/api/v1/analytics/devices", { query: { period } });
}

export function getTrackReport(
  period: AnalyticsPeriod,
  type?: TrackType
): Promise<{ items: TrackReportRow[] }> {
  return apiFetch("/api/v1/analytics/tracks", { query: { period, type } });
}

export function getMonthlyTracks(months = 12): Promise<{ items: MonthlyRow[] }> {
  return apiFetch("/api/v1/analytics/tracks/monthly", { query: { months } });
}

// Download a CSV export (needs the auth header, so fetch + blob, not a link).
export async function downloadAnalyticsCsv(
  type: string,
  period: AnalyticsPeriod,
  trackType?: string,
  filters?: {kind:string; search:string}
): Promise<void> {
  const csv = await apiFetch<string>("/api/v1/analytics/export", { query: { type, period, trackType, ...filters } });
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `radyoklasik-${type}-${period}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// --- Recordings (past programmes) --------------------------------------------

export function listRecordings(params: { q?: string; limit?: number; offset?: number } = {}): Promise<{
  items: RecordingItem[];
  total: number;
  storage?: RecordingStorageStats;
}> {
  return apiFetch("/api/v1/recordings", { query: params });
}

// Send (or re-send) a recording to R2 now.
export function uploadRecordingToCloud(id: string): Promise<RecordingItem> {
  return apiFetch(`/api/v1/recordings/${id}/upload`, { method: "POST" });
}

export function updateRecording(
  id: string,
  patch: Partial<{ title: string; artist: string; album: string; artwork: string | null; special: string | null }>
): Promise<RecordingItem> {
  return apiFetch(`/api/v1/recordings/${id}`, { method: "PATCH", body: patch });
}

export function replaceRecordingFile(id: string, file: File): Promise<RecordingItem> {
  const fd = new FormData();
  fd.append("file", file);
  return apiFetch(`/api/v1/recordings/${id}/file`, { method: "PUT", formData: fd });
}

export function deleteRecording(id: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/recordings/${id}`, { method: "DELETE" });
}

// <audio> can't send headers, so the preview URL carries the token.
export function recordingAudioUrl(id: string): string {
  return `/api/v1/recordings/${id}/audio?token=${encodeURIComponent(getToken() || "")}`;
}

export function getRecorder(): Promise<RecorderStatus> {
  return apiFetch("/api/v1/recordings/recorder");
}

export function startRecorder(payload: { title?: string; artist?: string; artwork?: string | null }): Promise<RecorderStatus> {
  return apiFetch("/api/v1/recordings/recorder/start", { method: "POST", body: payload });
}

export function stopRecorder(): Promise<RecorderStatus> {
  return apiFetch("/api/v1/recordings/recorder/stop", { method: "POST" });
}

export function listArtworks(): Promise<{ items: ArtworkItem[] }> {
  return apiFetch("/api/v1/recordings/artworks");
}

export function uploadArtwork(file: File): Promise<{ file: string; url: string }> {
  const fd = new FormData();
  fd.append("artwork", file);
  return apiFetch("/api/v1/recordings/artworks", { method: "POST", formData: fd });
}

export function deleteArtwork(file: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/recordings/artworks/${encodeURIComponent(file)}`, { method: "DELETE" });
}

// --- Listener chat, announcement, push -----------------------------------------

export function listChat(): Promise<{ items: ChatMessage[] }> {
  return apiFetch("/api/v1/chat");
}

export function postChat(message: string, sender?: string): Promise<ChatMessage> {
  return apiFetch("/api/v1/chat", { method: "POST", body: { message, sender } });
}

export function deleteChat(id: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/chat/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function clearChat(): Promise<{ cleared: boolean }> {
  return apiFetch("/api/v1/chat", { method: "DELETE" });
}

export function getAnnouncement(): Promise<Announcement> {
  return apiFetch("/api/v1/announcement");
}

export function setAnnouncement(text: string): Promise<Announcement> {
  return apiFetch("/api/v1/announcement", { method: "PUT", body: { text } });
}

export function clearAnnouncement(): Promise<Announcement> {
  return apiFetch("/api/v1/announcement", { method: "DELETE" });
}

export function getPushOverview(): Promise<PushOverview> {
  return apiFetch("/api/v1/notifications");
}

export function sendPush(payload: { title: string; subtitle?: string; body: string }): Promise<PushSend> {
  return apiFetch("/api/v1/notifications", { method: "POST", body: payload });
}

export function uploadTrackArtwork(id: string, file: File): Promise<Track & { fileTags?: { written: boolean } }> {
  const fd = new FormData();
  fd.append("artwork", file);
  return apiFetch(`/api/v1/library/tracks/${id}/artwork`, { method: "POST", formData: fd });
}

// <audio> can't send headers, so the URL carries the token.
export function trackAudioUrl(id: string): string {
  return `/api/v1/library/tracks/${id}/audio?token=${encodeURIComponent(getToken() || "")}`;
}

export interface StreamUrls {
  mp3: string;
  hd: string;
  low: string;
  hls: string;
}

export function getStreamUrls(): Promise<StreamUrls> {
  return apiFetch("/api/v1/playout/streams");
}
