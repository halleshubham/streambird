import type { Platform } from '../types/api';

/** The one-line "what is this" under a connected destination on the Destinations page. */
export function capabilityFor(platform: Platform): string {
  switch (platform) {
    case 'youtube':
      return 'YouTube channel · live and scheduled streams';
    case 'facebook':
      return 'Facebook Page · live video';
    case 'linkedin':
      return 'LinkedIn · live video';
    case 'twitch':
    default:
      // Twitch and every "custom RTMP" destination share the manual provider.
      return 'Twitch or custom RTMP · any server and stream key';
  }
}

export interface RtmpTile {
  id: string;
  name: string;
  /** Pre-filled "Ingest server URL". Only set where the platform's own documentation gives one fixed address; today none do (they are per channel or per event), so every tile leaves it empty. */
  ingestUrl: string | null;
  /** The label the form is pre-filled with. */
  label: string;
  /** One line on where to find the server URL and stream key. */
  hint: string;
  /** Placeholder for the URL field when it is not pre-filled. */
  urlPlaceholder: string;
}

/** Named shortcuts to the custom RTMP form. Guidance only: the server address differs per channel or event, so the host pastes it. */
export const RTMP_TILES: RtmpTile[] = [
  {
    id: 'kick',
    name: 'Kick',
    ingestUrl: null,
    label: 'Kick',
    hint: 'Kick creator dashboard, Channel, then Stream URL and Key.',
    urlPlaceholder: 'rtmps://… (from Kick)',
  },
  {
    id: 'x',
    name: 'X',
    ingestUrl: null,
    label: 'X',
    hint: 'Create a broadcast in X Media Studio (Producer) and copy its server URL and stream key.',
    urlPlaceholder: 'rtmp://… (from X Media Studio)',
  },
  {
    id: 'linkedin',
    name: 'LinkedIn',
    ingestUrl: null,
    label: 'LinkedIn',
    hint: 'Create a LinkedIn Live event and copy the stream URL and stream key it shows (LinkedIn Live access is needed).',
    urlPlaceholder: 'rtmps://… (from LinkedIn Live)',
  },
  {
    id: 'vimeo',
    name: 'Vimeo',
    ingestUrl: null,
    label: 'Vimeo',
    hint: 'Create a live event, choose an external encoder, then copy the RTMPS URL and stream key from the Stream panel.',
    urlPlaceholder: 'rtmps://… (from Vimeo)',
  },
  {
    id: 'instagram',
    name: 'Instagram',
    ingestUrl: null,
    label: 'Instagram',
    hint: 'Start a live from Instagram on a computer (Live Producer) and copy the server URL and stream key it gives you.',
    urlPlaceholder: 'rtmps://… (from Instagram)',
  },
  {
    id: 'brightcove',
    name: 'Brightcove',
    ingestUrl: null,
    label: 'Brightcove',
    hint: 'In Brightcove Live create a live job and copy its RTMP URL and stream name (the key).',
    urlPlaceholder: 'rtmp://… (from Brightcove Live)',
  },
];

/** Values to put in the custom RTMP form when a tile is chosen. */
export function formDefaultsForTile(tile: RtmpTile): { label: string; ingestServerUrl: string; placeholder: string } {
  return { label: tile.label, ingestServerUrl: tile.ingestUrl ?? '', placeholder: tile.urlPlaceholder };
}
