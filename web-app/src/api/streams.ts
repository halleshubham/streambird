import { api, uploadForm } from './client';
import type { Destination, ScheduleDetail, Stream, StreamListResponse, StreamStatusResponse } from '../types/api';

export function listStreams(limit = 20, offset = 0, view?: 'upcoming'): Promise<StreamListResponse> {
  return api.get(`/streams?limit=${limit}&offset=${offset}${view ? `&view=${view}` : ''}`);
}

export function getStream(id: string): Promise<Stream> {
  return api.get(`/streams/${id}`);
}

export function getStreamStatus(id: string): Promise<StreamStatusResponse> {
  return api.get(`/streams/${id}/status`);
}

export interface LiveCommentItem {
  seq: number;
  id: string;
  author: string;
  text: string;
  at: string;
  platform: string;
  source: string;
}
export interface LiveCommentsResponse {
  state: 'ok' | 'unavailable' | 'paused';
  message: string | null;
  comments: LiveCommentItem[];
  latest: number;
  pollAfterMs: number;
}

export function getLiveComments(id: string, since: number): Promise<LiveCommentsResponse> {
  return api.get(`/streams/${id}/comments?since=${since}`);
}

export function createStream(dto: {
  /** Optional when the stream's brand kit has a default title; blank/omitted takes it (else the server answers 400). */
  title?: string;
  description?: string;
  scheduledAt?: string;
  visibility?: 'public' | 'unlisted' | 'private';
  orientation?: 'landscape' | 'portrait';
  /** Required unless `recordOnly` is true. */
  destinationConnectionIds?: string[];
  /** Record only: no destination, the studio records to this computer (needs a plan with recording; 403 otherwise). */
  recordOnly?: boolean;
  /** Which brand kit a stream uses, for its thumbnail (when it has none of its own) and for a blank title/description: omitted = the destination's kit, else the account default; a kit id = that kit; null = none. */
  thumbnailBrandKitId?: string | null;
}): Promise<Stream> {
  return api.post('/streams', dto);
}

export function retryDestination(streamId: string, destinationId: string): Promise<Destination> {
  return api.post(`/streams/${streamId}/destinations/${destinationId}/retry`);
}

export function endStream(id: string): Promise<Stream> {
  return api.post(`/streams/${id}/end`);
}

// ---- Scheduled streams ----------------------------------------------------

export interface ScheduleStreamInput {
  title: string;
  description?: string;
  /** ISO-8601 instant. */
  scheduledAt: string;
  /** IANA zone the host scheduled in -- used to render the time in invites. */
  timezone: string;
  durationMinutes?: number;
  guestNotes?: string;
  visibility?: 'public' | 'unlisted' | 'private';
  orientation?: 'landscape' | 'portrait';
  destinationConnectionIds: string[];
  guestEmails?: string[];
  invitePassword?: string;
  /** Create the broadcast on YouTube now instead of at start. */
  createOnPlatforms?: boolean;
}

export type UpdateScheduleInput = Partial<Omit<ScheduleStreamInput, 'guestEmails' | 'invitePassword' | 'orientation'>> & {
  notifyGuests?: boolean;
};

export function scheduleStream(dto: ScheduleStreamInput): Promise<ScheduleDetail> {
  return api.post('/streams/schedule', dto);
}

export function getSchedule(id: string): Promise<ScheduleDetail> {
  return api.get(`/streams/${id}/schedule`);
}

export function updateSchedule(id: string, dto: UpdateScheduleInput): Promise<ScheduleDetail> {
  return api.patch(`/streams/${id}/schedule`, dto);
}

export function addScheduleGuests(id: string, emails: string[]): Promise<ScheduleDetail> {
  return api.post(`/streams/${id}/schedule/guests`, { emails });
}

export function removeScheduleGuest(id: string, inviteId: string): Promise<ScheduleDetail> {
  return api.delete(`/streams/${id}/schedule/guests/${inviteId}`);
}

export function resendScheduleInvite(id: string, inviteId: string): Promise<ScheduleDetail> {
  return api.post(`/streams/${id}/schedule/guests/${inviteId}/resend`);
}

export function cancelSchedule(id: string): Promise<void> {
  return api.post(`/streams/${id}/schedule/cancel`);
}

/** Starts a scheduled stream: creates the platform broadcasts and goes LIVE. */
export function startStream(id: string): Promise<Stream> {
  return api.post(`/streams/${id}/start`);
}

/** Silently discards a scheduled stream that never started (no guest emails, unlike cancelSchedule). */
export function deleteScheduledStream(id: string): Promise<void> {
  return api.delete(`/streams/${id}/schedule`);
}

// ---- Thumbnail --------------------------------------------------------------

export const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
export const THUMBNAIL_TYPES = ['image/jpeg', 'image/png'];

/** Multipart upload (XHR, so the caller can show progress). */
export function uploadScheduleThumbnail(id: string, file: File, onProgress?: (percent: number) => void): Promise<ScheduleDetail> {
  const form = new FormData();
  form.set('file', file);
  return uploadForm<ScheduleDetail>('PUT', `/streams/${id}/schedule/thumbnail`, form, onProgress);
}

export function removeScheduleThumbnail(id: string): Promise<ScheduleDetail> {
  return api.delete(`/streams/${id}/schedule/thumbnail`);
}

export interface ThumbnailState {
  hasThumbnail: boolean;
  thumbnailUpdatedAt: string | null;
  platformWarnings?: string[];
}

/** Thumbnail upload for any not-yet-ended stream (also a 'go live now' one). */
export function uploadStreamThumbnail(id: string, file: File, onProgress?: (percent: number) => void): Promise<ThumbnailState> {
  const form = new FormData();
  form.set('file', file);
  return uploadForm<ThumbnailState>('PUT', `/streams/${id}/thumbnail`, form, onProgress);
}

export function streamThumbnailUrl(id: string, version: string | number): string {
  return `/api/streams/${id}/thumbnail?v=${encodeURIComponent(String(version))}`;
}

/** URL of the stored thumbnail for an <img> (cookie-authenticated, same origin). */
export function scheduleThumbnailUrl(id: string, version: string | null): string {
  return `/api/streams/${id}/schedule/thumbnail${version ? `?v=${encodeURIComponent(version)}` : ''}`;
}
