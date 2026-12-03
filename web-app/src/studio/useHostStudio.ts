import { ChromaKeyer, DEFAULT_CHROMA, normalizeChroma, smoothMask, type ChromaSettings, type MaskBytes } from './chromaKey';
import {
  DEFAULT_LOWER_THIRD,
  drawLowerThird,
  normalizeLowerThird,
  normalizePresets,
  stepLowerThirdProgress,
} from './lowerThird';
import type { LowerThirdPreset, LowerThirdSettings } from './lowerThird';
import { HEADLINE_MAX_LENGTH, drawHeadlineBar, drawNameBar } from './newsDebate';
import { drawPoweredBy, poweredByBox } from './poweredBy';
import { DEFAULT_QR, drawQr, qrMatrix, qrRect, type QrSettings } from './qrOverlay';
import { ClockOverlay, DEFAULT_CLOCK, LEGACY_CLOCK_LOOK, clockFromKit, clockNow, normalizeClock, type Box, type ClockSettings } from './clock';
import { loadAnimatedLogo, type AnimatedFailReason, type AnimatedLogo } from './animatedLogo';
import { kitAdSequence, kitSetFor } from './brandKitSet';
import { AdLayer, MAX_AD_SIDE, type AdInfo, type AdPlacementInfo, type AdSource } from './adLayer';
import { adOverrideDiffs, adOverrideNote, adsOffStatus, offAdPlacements } from './adOff';
import { AD_DWELL_DEFAULT, AD_DWELL_RANGE, AD_PLACEMENTS, AD_PLACEMENT_LABEL, AD_SHOW_SEC_RANGE, MAX_ADS_PER_PLACEMENT, scheduleError, type AdManual, type AdPlacement, type AdSchedule } from './ads';
import { bitrateBetween, classifySendQuality, readOutboundVideo, type PicturePriority, type SendQuality } from './sendQuality';
import { createPersonSegmenter, type PersonSegmenter } from './personSegmenter';
import {
  buildAudioConstraints,
  buildVideoConstraints,
  describeMediaError,
  guessFacing,
  isIOS,
  loadDeviceChoice,
  nextCamera,
  normaliseDevices,
  otherFacing,
  pickFlipTarget,
  resolveRemembered,
  saveDeviceChoice,
  type DeviceOption,
  type Facing,
} from './cameraDevices';
import { recordingFileName, recordingSupported, startRecording as beginRecording, type StartedRecording } from './recorder';
import { SNAPSHOT_DEBOUNCE_MS, HostChangeTracker, applySupportCommand, isStaleCommand, buildSupportState, trackedValues, type HostControls, type RelayedSupportCommand } from './supportControl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isInProgress } from '../components/BirdBusy';
import { io, type Socket } from 'socket.io-client';
import { getMyLimits } from '../api/plans';
import { assetFileUrl, listBrandKits } from '../api/assets';
import { getStream, getStreamStatus, startStream } from '../api/streams';
import { listConnections } from '../api/connections';
import { mintHostToken, createInvite, updateLayout, getTurnCredentials } from '../api/studio';
import { ApiError } from '../api/client';
import type { BrandKit, DestinationFailure, PlatformConnection, PresetConfig, Stream, StreamStatusDestination } from '../types/api';
import {
  BRANDING_RANGES,
  DEFAULT_THEME_ID,
  LAYOUT_BY_ID,
  SCREEN_SHARE_ID,
  THEME_BY_ID,
  WALLPAPER_RANGES,
  canvasSizeFor,
  computeLayout,
  getTheme,
  isFramedLayout,
  isLayoutId,
  newsBarHeight,
  orderPeople,
  type CanvasTheme,
  type LayoutId,
  type Rect,
  type StreamOrientation,
} from './compose';
import {
  loadSlide,
  loadWallpaper,
  paintBackground,
  paintWallpaper,
  wallpaperFromDataUrl,
  wallpaperToDataUrl,
  type SlideImage,
  type Wallpaper,
} from './themePaint';

/** Person cut-out: if masks keep taking longer than this on average (ms), the cut-out is switched off. */
const SEG_TOO_SLOW_MS = 150;
const SEG_SLOW_AFTER = 5;

// Mirrors StreamDetailPage's own poll interval -- see that page for why
// 10s (fast enough to catch a destination's platformStatus climbing from
// "testing" to "live" without hammering every provider's API every call).
const DESTINATION_STATUS_POLL_MS = 10_000;

// Fallback only, used until (or unless) getTurnCredentials() resolves --
// see iceServersRef. STUN alone cannot traverse every NAT/firewall a
// guest might be behind, which is exactly what made some guests silently
// never show up on the host's canvas (confirmed live via rtc-state
// diagnostics); Cloudflare-issued TURN credentials are fetched below and
// used everywhere a RTCPeerConnection gets created in this file.
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
// Explicit rather than relying on browser defaults -- VDO.Ninja (a mature
// WebRTC production tool) leans on exactly these three constraints as its
// primary defense for participants on speakers rather than headphones.
const AUDIO_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

/** 'grid' and 'spotlight' are the original layouts; the rest are framed (see compose.ts). */
export type LayoutMode = LayoutId;

/** How long the "platforms need a few seconds" notice stays after Go live. */
export const GO_LIVE_NOTICE_MS = 10_000;

export type StreamResolution = 'sd' | 'hd' | 'fhd' | 'qhd';
const RESOLUTION_ORDER: StreamResolution[] = ['sd', 'hd', 'fhd', 'qhd'];

/** Compositing canvas size + the encoder bitrate cap that goes with it --
 * one shared encode fans out via MediaMTX to every destination at once
 * (YouTube/Facebook/Twitch/the relay), so resolution is necessarily a
 * single global choice per stream, not a per-destination setting. Locked
 * once live (see HostStudioPage) rather than supporting a mid-stream
 * resize -- resizing the canvas itself is harmless, but changing
 * resolution out from under an already-negotiated RTMP destination's own
 * transcode pipeline is an unnecessary risk for what this needs to do. */
export const RESOLUTIONS: Record<StreamResolution, { width: number; height: number; maxBitrate: number; label: string }> = {
  sd: { width: 640, height: 360, maxBitrate: 1_000_000, label: 'SD (360p)' },
  hd: { width: 1280, height: 720, maxBitrate: 3_000_000, label: 'HD (720p)' },
  fhd: { width: 1920, height: 1080, maxBitrate: 6_000_000, label: 'Full HD (1080p)' },
  qhd: { width: 2560, height: 1440, maxBitrate: 10_000_000, label: '2K (1440p)' },
};

interface Participant {
  id: string; // 'local' or a guest's socketId
  pc: RTCPeerConnection | null; // null for 'local' -- it never negotiates with itself
  videoEl: HTMLVideoElement; // never mounted in the DOM tree -- pure canvas.drawImage source, same as the original vanilla build
  displayName: string;
  videoTrack: MediaStreamTrack | null;
  audioTrack: MediaStreamTrack | null;
  audioEnabled: boolean;
  videoEnabled: boolean;
  joinedAt: number; // performance.now() at creation -- drives the lower-third's slide-in animation
  onStage: boolean; // false = "backstage": excluded from the composited canvas and the broadcast audio mix
  /** Green screen for this person: settings, the picture shown behind them (if any), and the GPU keyer (made on first use). */
  chroma: ChromaSettings;
  chromaBg: Wallpaper | null;
  keyer: ChromaKeyer | null;
  /** Person cut-out: the latest smoothed "this is the person" mask for their video, and when it was made. */
  mask: MaskBytes | null;
  maskAt: number;
  /** The settings panel is open for this person, so keep a mask coming even before the cut-out is switched on. */
  segPreview: boolean;
}

export interface ParticipantView {
  id: string;
  displayName: string;
  audioEnabled: boolean;
  /** False for e.g. a screen share captured without system audio -- nothing to mute. */
  hasAudio: boolean;
  videoEnabled: boolean;
  isLocal: boolean;
  isScreenShare: boolean;
  onStage: boolean;
  pinned: boolean;
  chroma: ChromaSettings;
  /** File name of the picture behind them, if one is set. */
  chromaBgName: string | null;
  /** The picture itself (read-only), so the settings panel can preview the result. */
  chromaBgCanvas: HTMLCanvasElement | null;
  /** Their raw (un-keyed) video, for the colour picker preview. */
  stream: MediaStream | null;
}

export type LogoPosition = 'left' | 'right';

export interface Branding {
  logoSize: number;
  /** Which top corner the logo sits in. */
  logoPosition: LogoPosition;
  newsText: string;
  nameFontSize: number;
  /** Ticker text size in canvas pixels (the bar grows with it). */
  newsFontSize: number;
}

const DEFAULT_BRANDING: Branding = {
  logoSize: BRANDING_RANGES.logoSize.default,
  logoPosition: 'left',
  newsText: '',
  nameFontSize: BRANDING_RANGES.nameFontSize.default,
  newsFontSize: BRANDING_RANGES.newsFontSize.default,
};

/** Slideshow images the host loads for the slide layouts (kept in memory for this session). */
export const MAX_SLIDES = 40;

const thumbCache = new WeakMap<HTMLCanvasElement, string>();

/** A small JPEG of a slide for the controller's thumbnail strip (cached per slide, so adding slides doesn't redo the old ones). */
function slideThumb(slide: SlideImage): string {
  const cached = thumbCache.get(slide.canvas);
  if (cached) return cached;
  const w = 160;
  const t = document.createElement('canvas');
  t.width = w;
  t.height = Math.max(1, Math.round((slide.canvas.height / slide.canvas.width) * w));
  t.getContext('2d')!.drawImage(slide.canvas, 0, 0, t.width, t.height);
  const url = t.toDataURL('image/jpeg', 0.6);
  thumbCache.set(slide.canvas, url);
  return url;
}

/** How a tile is drawn: the original 'contain' fit with square corners, or a rounded 'cover' fit for framed layouts. */
interface TileStyle {
  fit: 'cover';
  radius: number;
  theme: CanvasTheme;
  /** False when the layout draws its own name bar under the tile (TV news debate): no name pill over the picture. */
  nameLabel?: boolean;
}

/** A named, saved bundle of layout + branding settings -- session-lifetime only (see useHostStudio scenes state). */
export interface Scene {
  name: string;
  layoutMode: LayoutMode;
  branding: Branding;
  themeId?: string;
}

// The screen-share track lives in the same participantsRef Map as every
// real guest/host entry (so it rides the existing grid/spotlight draw loop
// and the generic per-guest room-monitor relay for free) but under this
// clearly-synthetic key, never a real socket id.
// (SCREEN_SHARE_ID is shared with compose.ts.)

/**
 * Timer source that keeps ticking while the tab is hidden. requestAnimationFrame
 * stops entirely in a background tab and main-thread timers are throttled to
 * ~1/s, which would freeze the composited canvas (and therefore the whole
 * broadcast) the moment a single-screen host switches tab or minimizes the
 * window. Worker timers aren't throttled that way. Returns null where
 * workers aren't available -- callers fall back to rAF / setInterval.
 */
function createTickWorker(): Worker | null {
  try {
    const src =
      "let d=null,k=null;onmessage=e=>{if(e.data==='start'){d=setInterval(()=>postMessage('draw'),33);k=setInterval(()=>postMessage('key'),2000)}else if(e.data==='stop'){clearInterval(d);clearInterval(k)}}";
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    return worker;
  } catch {
    return null;
  }
}

/** degradationPreference tells Chrome what to give up under pressure. Browsers that ignore it are left as they were. */
async function applyPicturePriority(sender: RTCRtpSender, priority: PicturePriority): Promise<void> {
  try {
    const params = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
    params.degradationPreference = priority;
    await sender.setParameters(params as RTCRtpSendParameters);
  } catch {
    // Not supported here: the browser keeps its own default.
  }
}

// Per-stream, per-browser studio state that survives a reload: layout,
// branding (incl. the logo, as a data URL), scenes, resolution -- plus
// whether this browser already took the stream live, which is what lets a
// reloaded page re-publish on its own instead of waiting for a first-ever
// "Go live". Deliberately localStorage, not the backend: it's host-side
// presentation state, and a guest/another device never needs it.
interface PersistedStudioState {
  layoutMode: LayoutMode;
  resolution: StreamResolution;
  /** Sharper picture ('maintain-resolution') vs smoother motion ('balanced', the default). */
  picturePriority: PicturePriority;
  branding: Branding;
  themeId: string;
  scenes: Scene[];
  lowerThird: LowerThirdSettings;
  lowerThirdPresets: LowerThirdPreset[];
  /** The TV news debate layout's headline (per stream, like the ticker). Absent in state saved before it existed = empty. */
  headline: string;
  logoDataUrl: string | null;
  wentLive: boolean;
  /** When the host pressed Go live (ms since epoch), for the live timer on the stage; survives a reload while live. */
  liveSince: number | null;
  /** The QR code widget's text, corner and size (whether it is showing is never kept: it starts hidden). */
  qr: QrSettings;
  /** The brand kit applied to this stream: undefined = never chosen (the destination's or default kit is applied once), null = chosen manual. */
  brandKitId: string | null;
  /** True from the moment a kit is chosen for the stream until its first full apply (logo, wallpaper AND ads) has finished: a studio that opens with this set applies the kit completely, not just the reload top-up. */
  kitPending: boolean;
  /** The host's own green-screen settings (guests' are per visit and not kept). */
  chroma: ChromaSettings;
  /** Per-stream ad overrides (on/off, schedule, where the file came from). The pictures themselves: adFilesKey / the asset library. */
  ads: Partial<Record<AdPlacement, PersistedAd>>;
  /** The 2nd..5th ad of each placement (ad sequences), in play order. Absent in state saved before sequences. */
  adsMore: Partial<Record<AdPlacement, PersistedAd[]>>;
  /** "Shrink picture while ads show" for this stream; undefined = the kit's choice (default on). */
  adsShrink: boolean;
  /** The on-air date and time for this stream. undefined = never decided: the stream's kit supplies it (off when there is none). Once set, it wins over the kit on every reload. */
  clock: ClockSettings;
  /** The kit whose clock settings these still are; null = the host changed them for this stream. */
  clockKitId: string | null;
}
interface PersistedAd {
  source: AdSource;
  assetId: string | null;
  name: string;
  enabled: boolean;
  schedule: AdSchedule;
  /** Seconds shown for (interval) / before the next ad (always on). Absent in state saved before sequences. */
  showSec?: number;
}
// Ad pictures picked on this computer (small ones only) live under their own key, like the wallpaper.
const adFilesKey = (streamId: string) => `streambird:studio:${streamId}:adfiles:v1`;
/** Where a computer-picked ad is kept: the placement for its first ad (the format from before sequences), `placement#n` for the n-th. */
const adFileKey = (placement: AdPlacement, index: number) => (index === 0 ? placement : `${placement}#${index}`);
function loadAdFiles(streamId: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(adFilesKey(streamId));
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}
function saveAdFiles(streamId: string, files: Record<string, string>) {
  try {
    localStorage.setItem(adFilesKey(streamId), JSON.stringify(files));
  } catch {
    // Storage full/blocked: the pictures just do not survive a reload.
  }
}
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
/** Ads picked on this computer: pictures only, and not absurdly large (the canvas holds them in memory). */
const MAX_AD_FILE_BYTES = 12 * 1024 * 1024;
const AD_FILE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const EMPTY_AD: AdPlacementInfo = { hasMedia: false, source: null, assetId: null, name: null, previewUrl: null, enabled: true, schedule: { mode: 'continuous' }, manual: null, showSec: AD_DWELL_DEFAULT, still: false, stillReason: null, window: null, aspect: null, more: [], current: null };
const persistKey = (streamId: string) => `streambird:studio:${streamId}:v1`;
// The host's green-screen background picture lives in its own key (a full quota must not drop the rest).
const chromaBgKey = (streamId: string) => `streambird:studio:${streamId}:chromabg:v1`;
interface SavedChromaBg {
  name: string;
  width: number;
  height: number;
  dataUrl: string;
}
function loadSavedChromaBg(streamId: string): SavedChromaBg | null {
  try {
    const raw = localStorage.getItem(chromaBgKey(streamId));
    return raw ? (JSON.parse(raw) as SavedChromaBg) : null;
  } catch {
    return null;
  }
}
function saveChromaBg(streamId: string, value: SavedChromaBg | null): boolean {
  try {
    if (value) localStorage.setItem(chromaBgKey(streamId), JSON.stringify(value));
    else localStorage.removeItem(chromaBgKey(streamId));
    return true;
  } catch {
    return false;
  }
}

function loadPersisted(streamId: string): Partial<PersistedStudioState> {
  try {
    const raw = localStorage.getItem(persistKey(streamId));
    return raw ? (JSON.parse(raw) as Partial<PersistedStudioState>) : {};
  } catch {
    return {};
  }
}

function savePersisted(streamId: string, patch: Partial<PersistedStudioState>) {
  try {
    localStorage.setItem(persistKey(streamId), JSON.stringify({ ...loadPersisted(streamId), ...patch }));
  } catch {
    // Storage full/blocked (private mode) -- persistence is best-effort.
  }
}

/**
 * Starting a stream from a preset: the quality, ticker and brand kit are studio settings that live in this browser
 * (see PersistedStudioState), so they are written for the new stream before its studio opens. `cfg` is the preset's
 * `effectiveConfig` (already checked against the plan by the server). Omitted keys leave the studio's own defaults.
 */
export function seedStudioFromPreset(streamId: string, cfg: PresetConfig): void {
  const patch: Partial<PersistedStudioState> = {};
  if (cfg.quality && cfg.quality in RESOLUTIONS) patch.resolution = cfg.quality;
  if (cfg.tickerEnabled !== undefined || cfg.tickerText !== undefined) {
    patch.branding = { ...DEFAULT_BRANDING, newsText: cfg.tickerEnabled === false ? '' : (cfg.tickerText ?? '') };
  }
  if (cfg.brandKitId !== undefined) {
    patch.brandKitId = cfg.brandKitId;
    patch.kitPending = typeof cfg.brandKitId === 'string'; // chosen on the form, but nothing of it is on the canvas yet
  }
  if (Object.keys(patch).length > 0) savePersisted(streamId, patch);
}

// The wallpaper lives under its own key: it can be large, and a full storage quota must not
// stop the layout/branding state above from saving.
interface PersistedWallpaper {
  name: string;
  width: number;
  height: number;
  dataUrl: string;
  focusX: number;
  focusY: number;
  dim: number;
}
const wallpaperKey = (streamId: string) => `streambird:studio:${streamId}:wallpaper:v1`;

function loadPersistedWallpaper(streamId: string): PersistedWallpaper | null {
  try {
    const raw = localStorage.getItem(wallpaperKey(streamId));
    return raw ? (JSON.parse(raw) as PersistedWallpaper) : null;
  } catch {
    return null;
  }
}

/** Returns false when it could not be saved (storage full or blocked): the wallpaper then lasts for this session only. */
function savePersistedWallpaper(streamId: string, wp: PersistedWallpaper | null): boolean {
  try {
    if (wp) localStorage.setItem(wallpaperKey(streamId), JSON.stringify(wp));
    else localStorage.removeItem(wallpaperKey(streamId));
    return true;
  } catch {
    return false;
  }
}

/**
 * All of the imperative WebRTC/Web Audio/canvas-compositing logic from the
 * original web/host.js, ported behind a hook -- the underlying protocol
 * logic is unchanged (same event-driven design, same fixes for the bugs
 * found tonight), only the UI layer moved to React. Heavy mutable state
 * (peer connections, audio graph nodes, the canvas draw loop) stays in
 * refs exactly like the vanilla module-level variables it replaces; only
 * what the UI needs to render is React state.
 *
 * Each guest's RTCPeerConnection (see handleGuestOffer) is bidirectional:
 * it both sends the host's own camera/mic to that guest and receives the
 * guest's, carrying the full-mesh "meeting room" on the exact same
 * connection the canvas compositor already uses to receive that guest's
 * video. Guest-to-guest connections don't touch this file at all -- see
 * useGuestStudio, which negotiates those directly between guests.
 */
export function useHostStudio(streamId: string | undefined) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  /** Offscreen canvas the scene is drawn on while ads make the picture shrink (see ads.ts, SHRINK RULE). */
  const sceneCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [stream, setStream] = useState<Stream | null>(null);
  // `busy` marks a status for an ACTION the host is waiting on (going live, ending): only those get the big bird in
  // the middle of the screen. Other "…" statuses (a guest joining, reconnecting) are information, never a blocker.
  const [status, setStatus] = useState<{ text: string; isError: boolean; busy?: boolean; warn?: boolean; failures?: DestinationFailure[] } | null>(null);
  // Plain confirmations ("Applied brand kit ...") fade by themselves; errors, warnings, failures and "in progress" notices
  // stay until replaced or closed (dismissStatus).
  useEffect(() => {
    if (!status || status.isError || status.busy || status.failures || isInProgress(status.text)) return;
    const t = setTimeout(() => setStatus((cur) => (cur === status ? null : cur)), status.warn ? 15_000 : 6_000);
    return () => clearTimeout(t);
  }, [status]);
  const dismissStatus = useCallback(() => setStatus(null), []);
  /** After a reload: the ads put back from this stream's saved state, until the switched-off / differs-from-kit note has been shown. */
  const restoredAdsRef = useRef<{ saved: Partial<Record<AdPlacement, PersistedAd>>; pending: number } | null>(null);
  const [inviteMessage, setInviteMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const [participantsView, setParticipantsView] = useState<ParticipantView[]>([]);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('grid');
  const [resolution, setResolutionState] = useState<StreamResolution>('hd');
  // The best quality the host's plan allows (GET /plans/me); until it loads, nothing is restricted.
  const [brandKits, setBrandKits] = useState<BrandKit[]>([]);
  const [brandKitsLoaded, setBrandKitsLoaded] = useState(false);
  const [activeKitId, setActiveKitId] = useState<string | null>(null);
  const [canBrandLibrary, setCanBrandLibrary] = useState(false);
  const kitInitRef = useRef(false);
  const [maxResolution, setMaxResolution] = useState<StreamResolution>('fhd');
  /** Plan allows green screen (Pro and up). Client-side only: the keying happens in this browser. */
  const [canChromaKey, setCanChromaKey] = useState(false);
  const canChromaKeyRef = useRef(false);
  /** Plan allows animated lower-third banners (Pro and up). Drawn client-side, like green screen. */
  const [canLowerThird, setCanLowerThird] = useState(false);
  const canLowerThirdRef = useRef(false);
  /** Free plan: draw the small "Powered by StreamBird" mark (see poweredBy.ts). */
  const showMarkRef = useRef(false);
  /** Ads on the picture (adLayer.ts). 'free' = the plan carries a StreamBird ad instead of the host's own. */
  const adLayerRef = useRef<AdLayer | null>(null);
  if (!adLayerRef.current) adLayerRef.current = new AdLayer();
  const [adsShrink, setAdsShrinkState] = useState(true);
  /** The on-air date and time (clock.ts). The ref is what the draw loop reads. */
  const [clock, setClockState] = useState<ClockSettings>({ ...DEFAULT_CLOCK });
  const clockRef = useRef<ClockSettings>({ ...DEFAULT_CLOCK });
  const [clockKitId, setClockKitId] = useState<string | null>(null);
  const clockOverlayRef = useRef<ClockOverlay | null>(null);
  if (!clockOverlayRef.current) clockOverlayRef.current = new ClockOverlay();
  const [adsPlan, setAdsPlan] = useState<'unknown' | 'free' | 'custom'>('unknown');
  const [adsUi, setAdsUi] = useState<Record<AdPlacement, AdPlacementInfo>>({ lower_third: EMPTY_AD, side_third: EMPTY_AD, full_screen: EMPTY_AD, l_shape: EMPTY_AD });
  /** Lower-third text and look (kept per stream in this browser), the banner on/off state, and saved texts. */
  const [lowerThird, setLowerThirdState] = useState<LowerThirdSettings>({ ...DEFAULT_LOWER_THIRD });
  const lowerThirdRef = useRef<LowerThirdSettings>({ ...DEFAULT_LOWER_THIRD });
  /** Headline text of the TV news debate layout (per stream, kept in this browser). */
  const [headline, setHeadlineState] = useState('');
  const headlineRef = useRef('');
  const [lowerThirdLive, setLowerThirdLive] = useState(false);
  const lowerThirdLiveRef = useRef(false);
  const lowerThirdProgressRef = useRef(0);
  const lowerThirdFrameRef = useRef<number | null>(null);
  const lowerThirdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lowerThirdPresets, setLowerThirdPresets] = useState<LowerThirdPreset[]>([]);
  /** The person cut-out model: loaded the first time someone turns "Any background" on. */
  const [cutoutState, setCutoutState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [cutoutError, setCutoutError] = useState<string | null>(null);
  const segmenterRef = useRef<PersonSegmenter | null>(null);
  const segLoadRef = useRef<Promise<PersonSegmenter | null> | null>(null);
  const segIntervalRef = useRef(66);
  const segAvgMsRef = useRef(0);
  const segSamplesRef = useRef(0);
  /** The host's own green-screen settings and background, kept here so they apply the moment the camera starts. */
  const hostChromaRef = useRef<{ settings: ChromaSettings; bg: Wallpaper | null; bgData: SavedChromaBg | null }>({ settings: { ...DEFAULT_CHROMA }, bg: null, bgData: null });
  const streamIdRef = useRef<string | null>(null);
  /** Plan allows recording to the host's own computer (Pro and up). */
  const [canRecord, setCanRecord] = useState(false);
  /** Set while a local recording runs: when it began (ms), so the page can show the clock. */
  const [recordingSince, setRecordingSince] = useState<number | null>(null);
  const recorderRef = useRef<StartedRecording | null>(null);
  /** The recording that just finished (for the end screen's "Download recording"); the blob exists only when it was kept in memory. */
  const [lastRecording, setLastRecording] = useState<{ fileName: string; savedToDisk: boolean; blob: Blob | null } | null>(null);
  /** When the host pressed Go live (ms), for the live timer badge. */
  const [liveSince, setLiveSince] = useState<number | null>(null);
  /** True once the stream has been ended from this studio: the page shows the persistent end screen instead of redirecting. */
  const [streamEnded, setStreamEnded] = useState(false);
  /** The last guest invite created here (for the share buttons). */
  const [lastInvite, setLastInvite] = useState<{ url: string; passwordProtected: boolean } | null>(null);
  /** Guests at once allowed by the plan (display only). */
  const [maxGuests, setMaxGuests] = useState<number | null>(null);
  /** QR code on the picture: the settings are kept per stream, "shown" never is (it is on demand). */
  const [qr, setQrState] = useState<QrSettings>(DEFAULT_QR);
  const [qrShown, setQrShown] = useState(false);
  const qrDrawRef = useRef<{ shown: boolean; matrix: boolean[][] | null; corner: QrSettings['corner']; size: QrSettings['size'] }>({ shown: false, matrix: null, corner: 'bl', size: 'm' });
  const clampResolution = useCallback(
    (r: StreamResolution) => (RESOLUTION_ORDER.indexOf(r) > RESOLUTION_ORDER.indexOf(maxResolution) ? maxResolution : r),
    [maxResolution],
  );
  const setResolution = useCallback(
    (r: StreamResolution) => {
      if (recorderRef.current) return; // the canvas size is fixed while a recording runs
      setResolutionState(clampResolution(r));
    },
    [clampResolution],
  );
  const [cameraStarting, setCameraStarting] = useState(false);
  const [cameraStarted, setCameraStarted] = useState(false);
  // Camera and microphone choice (cameraDevices.ts). Lists come from enumerateDevices(); labels are only filled in after permission.
  const [cameraDevices, setCameraDevices] = useState<DeviceOption[]>([]);
  const [micDevices, setMicDevices] = useState<DeviceOption[]>([]);
  const [cameraId, setCameraId] = useState<string | null>(null);
  const [micId, setMicId] = useState<string | null>(null);
  const [switchingDevice, setSwitchingDevice] = useState(false);
  const devicesRef = useRef<{ cams: DeviceOption[]; mics: DeviceOption[] }>({ cams: [], mics: [] });
  const cameraIdRef = useRef<string | null>(null);
  const micIdRef = useRef<string | null>(null);
  const cameraFacingRef = useRef<Facing>('user');
  const switchingRef = useRef(false);
  const [isLive, setIsLive] = useState(false);
  const [picturePriority, setPicturePriorityState] = useState<PicturePriority>('balanced');
  const picturePriorityRef = useRef<PicturePriority>('balanced');
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  /** What the browser is really sending (null until the first reading, and whenever not live). */
  const [sendQuality, setSendQuality] = useState<SendQuality | null>(null);
  /** Shown for a few seconds after the host presses Go live: the platforms need a moment to start showing the stream. */
  const [goLiveNotice, setGoLiveNotice] = useState(false);
  const goLiveNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ending, setEnding] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [branding, setBranding] = useState<Branding>({ ...DEFAULT_BRANDING });
  const [themeId, setThemeIdState] = useState<string>(DEFAULT_THEME_ID);
  const [slides, setSlides] = useState<{ name: string; thumb: string }[]>([]);
  const [slideIndex, setSlideIndex] = useState(0);
  const [wallpaper, setWallpaperState] = useState<{ name: string; width: number; height: number } | null>(null);
  const [wallpaperFocus, setWallpaperFocusState] = useState<{ x: number; y: number }>({ x: WALLPAPER_RANGES.focus.default, y: WALLPAPER_RANGES.focus.default });
  const [wallpaperDim, setWallpaperDimState] = useState<number>(WALLPAPER_RANGES.dim.default);
  // Scenes only need to persist for the lifetime of this studio session --
  // in-memory React state, deliberately not persisted to the backend/DB.
  const [scenes, setScenes] = useState<Scene[]>([]);
  const scenesRef = useRef<Scene[]>([]);
  scenesRef.current = scenes;
  const orientationRef = useRef<StreamOrientation>('landscape');
  orientationRef.current = stream?.orientation ?? 'landscape';
  const [activeSceneName, setActiveSceneName] = useState<string | null>(null);
  const [destinations, setDestinations] = useState<StreamStatusDestination[]>([]);
  const [connectionById, setConnectionById] = useState<Map<string, PlatformConnection>>(new Map());
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [resumeAttempted, setResumeAttempted] = useState(false);
  const [startingScheduled, setStartingScheduled] = useState(false);

  const hostTokenRef = useRef<string | null>(null);
  const iceServersRef = useRef<RTCIceServer[]>(DEFAULT_ICE_SERVERS);
  const socketRef = useRef<Socket | null>(null);
  const participantsRef = useRef<Map<string, Participant>>(new Map());
  const pendingDisplayNamesRef = useRef<Map<string, string>>(new Map());
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioDestinationRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const audioSourceNodesRef = useRef<Map<string, MediaStreamAudioSourceNode>>(new Map());
  const layoutModeRef = useRef<LayoutMode>('grid');
  const drawingRef = useRef(false);
  const brandingRef = useRef<Branding & { logoImg: HTMLImageElement | null }>({ ...DEFAULT_BRANDING, logoImg: null });
  const themeIdRef = useRef<string>(DEFAULT_THEME_ID);
  const slidesRef = useRef<SlideImage[]>([]);
  const slideIndexRef = useRef(0);
  const wallpaperRef = useRef<Wallpaper | null>(null);
  const wallpaperDataUrlRef = useRef<string | null>(null);
  const wallpaperSettingsRef = useRef({ x: WALLPAPER_RANGES.focus.default as number, y: WALLPAPER_RANGES.focus.default as number, dim: WALLPAPER_RANGES.dim.default as number });
  const newsScrollXRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const whipPcRef = useRef<RTCPeerConnection | null>(null);
  const whipResourceUrlRef = useRef<string | null>(null);
  const keyFrameIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const endingStreamRef = useRef(false);
  const pinnedIdRef = useRef<string | null>(null);
  const tickWorkerRef = useRef<Worker | null>(null);
  const drawGenRef = useRef(0);
  const forceKeyFrameRef = useRef<(() => void) | null>(null);
  const autoResumeTriedRef = useRef(false);
  // Crossfade-on-change: a snapshot of the canvas taken the instant a layout
  // (or scene, which calls setLayout internally) change is requested, faded
  // out over the newly-drawn frame for TRANSITION_MS so switches are a
  // dissolve instead of a hard cut.
  const transitionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const transitionStateRef = useRef<{ startedAt: number } | null>(null);
  // Identity of the last frame's composited entries (ids, in draw order) --
  // compared every frame so a guest joining/leaving (or going on/off stage)
  // mid-session triggers the same crossfade as an explicit layout/scene
  // change, instead of the canvas hard-cutting to the new grid the instant
  // their video becomes ready. '' sentinel skips the very first real frame,
  // which has no prior content worth fading from.
  const lastEntriesKeyRef = useRef<string>('');
  const logoAppearedAtRef = useRef<number | null>(null);
  // An animated GIF logo: decoded frames + when it started. brandingRef.logoImg stays the static first frame
  // (natural size, and the fallback when ImageDecoder is missing or the GIF is over the caps).
  const logoAnimRef = useRef<{ anim: AnimatedLogo; startedAt: number } | null>(null);
  const logoAnimTokenRef = useRef(0);
  /** Why the GIF logo shows as a still picture on the broadcast (null: animating, or not a GIF). Drives the notice by the logo controls. */
  const [logoStill, setLogoStill] = useState<AnimatedFailReason | null>(null);
  // Shown on the branded StreamBird slide that fills the canvas while nobody
  // is on camera -- see drawBrandSlide. The image is StreamBird's own logo,
  // not the host's custom overlay logo (brandingRef.logoImg).
  const streamTitleRef = useRef('');
  const brandImgRef = useRef<HTMLImageElement | null>(null);
  const tickerAppearedAtRef = useRef<number | null>(null);
  // Remote control by a superadmin support session (supportControl.ts). Inert unless the server relays a `support:command`
  // / `support:state-request` on this authenticated host socket (only a validated, act-mode support session can cause one).
  const supportTrackerRef = useRef<HostChangeTracker>(new HostChangeTracker());
  const supportTickerStashRef = useRef({ text: '' });
  const supportWatchingRef = useRef(false);
  const supportRevRef = useRef(0);
  const supportQueueRef = useRef<Promise<void>>(Promise.resolve());
  const supportHandlersRef = useRef<{ command: (raw: unknown) => void; request: () => void } | null>(null);

  function renderParticipantList() {
    const view: ParticipantView[] = [...participantsRef.current.values()].map((p) => ({
      id: p.id,
      displayName: p.displayName,
      audioEnabled: p.audioEnabled,
      hasAudio: p.audioTrack != null,
      videoEnabled: p.videoEnabled,
      isLocal: p.id === 'local',
      isScreenShare: p.id === SCREEN_SHARE_ID,
      onStage: p.onStage,
      pinned: p.id === pinnedIdRef.current,
      chroma: p.chroma,
      chromaBgName: p.chromaBg?.name ?? null,
      chromaBgCanvas: p.chromaBg?.canvas ?? null,
      stream: p.videoEl.srcObject instanceof MediaStream ? p.videoEl.srcObject : null,
    }));
    setParticipantsView(view);
  }

  // ---- Audio mixing ----------------------------------------------------
  //
  // One full mix of everyone, incl. the host -- the audio half of the
  // outbound WHIP publish. (There used to also be a per-guest mix-minus
  // destination here, for the old host-relayed room monitor; full-mesh
  // guest-to-guest connections replaced that -- see useGuestStudio -- so
  // each participant's mic now only ever needs to feed this one mix.)

  function ensureAudioMix() {
    if (!audioContextRef.current) {
      audioContextRef.current = new AudioContext();
      audioDestinationRef.current = audioContextRef.current.createMediaStreamDestination();
      // A destination with nothing connected to it produces no audio at all:
      // Chrome sends zero RTP packets, so a camera-less publish arrived with
      // video only, and the relay's ffmpeg (which maps an audio stream) never
      // started -- nothing reached Facebook/YouTube. A constant zero source
      // keeps real (silent) Opus packets flowing; a mic connected later just
      // mixes in alongside it. Verified in Chromium: 0 packets without it,
      // ~50 packets/s with it.
      const silence = audioContextRef.current.createConstantSource();
      silence.offset.value = 0;
      silence.connect(audioDestinationRef.current);
      silence.start();
    }
  }

  function connectAudioTrack(key: string, track: MediaStreamTrack | null | undefined) {
    if (!track) return;
    ensureAudioMix();
    if (audioSourceNodesRef.current.has(key)) return;

    const source = audioContextRef.current!.createMediaStreamSource(new MediaStream([track]));
    audioSourceNodesRef.current.set(key, source);

    source.connect(audioDestinationRef.current!);

    // Also route to the host's own speakers so the producer can actually
    // hear everyone live while producing -- audioDestinationRef only ever
    // feeds the outbound WHIP broadcast, never the host's local output
    // device, so without this the host had no way to literally hear a
    // guest (or a shared screen's audio) at all. Skip the host's own mic
    // ('local') to avoid feeding it straight back into the host's own
    // speakers (echo/feedback).
    if (key !== 'local') {
      source.connect(audioContextRef.current!.destination);
    }
  }

  function removeParticipantAudio(key: string) {
    audioSourceNodesRef.current.get(key)?.disconnect();
    audioSourceNodesRef.current.delete(key);
  }

  /** Adds the host's own local camera/mic tracks to an already-negotiated
   * per-guest connection (see handleGuestOffer) so that guest's page
   * starts receiving the host's video/audio too, not just sending its own.
   * A no-op per track if the host's camera hasn't started yet -- called
   * again, later, from startCamera for every guest already connected at
   * that point. */
  function addHostTracksTo(pc: RTCPeerConnection) {
    const local = participantsRef.current.get('local');
    if (!local) return;
    const stream = new MediaStream([local.videoTrack, local.audioTrack].filter((t): t is MediaStreamTrack => !!t));
    if (local.videoTrack) pc.addTrack(local.videoTrack, stream);
    if (local.audioTrack) pc.addTrack(local.audioTrack, stream);
  }

  // ---- Canvas compositing ----------------------------------------------

  const LOWER_THIRD_ACCENT = '#7c3aed'; // matches --accent in index.css -- canvas can't read CSS custom properties
  const ENTRANCE_MS = 400;

  function easeOutCubic(t: number): number {
    return 1 - Math.pow(1 - t, 3);
  }

  /**
   * What viewers see until a camera/screen is on stage: a StreamBird-branded
   * slide instead of a black frame. Lets the host go live (and guests join)
   * without having to enable a camera first.
   */
  function drawBrandSlide(w: number, h: number, now: number) {
    const ctx = ctxRef.current!;
    if (!brandImgRef.current) {
      const img = new Image();
      img.src = '/logo.png';
      brandImgRef.current = img;
    }
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#1b1038');
    bg.addColorStop(1, '#0e0e16');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    const glow = ctx.createRadialGradient(w * 0.3, h * 0.2, 0, w * 0.3, h * 0.2, w * 0.6);
    glow.addColorStop(0, 'rgba(124,58,237,0.35)');
    glow.addColorStop(1, 'rgba(124,58,237,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    const unit = Math.min(w / 1280, h / 720); // identical to h / 720 on a 16:9 canvas; keeps type inside a narrow portrait one
    const top = h > w ? h * 0.34 : h * 0.24;
    const cx = w / 2;
    const img = brandImgRef.current;
    const logoH = 150 * unit;
    const bob = Math.sin(now / 700) * 6 * unit;
    if (img.complete && img.naturalHeight > 0) {
      const logoW = (img.naturalWidth / img.naturalHeight) * logoH;
      ctx.drawImage(img, cx - logoW / 2, top + bob, logoW, logoH);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${64 * unit}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
    ctx.fillText('StreamBird', cx, top + logoH + 80 * unit);
    const title = streamTitleRef.current;
    if (title) {
      ctx.fillStyle = '#d9ccff';
      ctx.font = `500 ${30 * unit}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
      ctx.fillText(title.length > 60 ? `${title.slice(0, 57)}…` : title, cx, top + logoH + 135 * unit);
    }
    ctx.fillStyle = '#9d8fc9';
    ctx.font = `400 ${22 * unit}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
    ctx.fillText('Live now — we’ll be on screen in a moment', cx, top + logoH + 180 * unit);
    ctx.textAlign = 'start';
  }

  function drawLogo(now: number) {
    const b = brandingRef.current;
    if (!b.logoImg) return;
    const ctx = ctxRef.current!;
    let alpha = 1;
    let yOffset = 0;
    const appearedAt = logoAppearedAtRef.current;
    if (appearedAt !== null) {
      const t = Math.min((now - appearedAt) / ENTRANCE_MS, 1);
      const eased = easeOutCubic(t);
      alpha = eased;
      yOffset = (1 - eased) * -20;
      if (t >= 1) logoAppearedAtRef.current = null;
    }
    const scale = b.logoSize / b.logoImg.naturalHeight;
    ctx.globalAlpha = alpha;
    const logoW = b.logoImg.naturalWidth * scale;
    const logoX = b.logoPosition === 'right' ? ctx.canvas.width - 16 - logoW : 16;
    const animated = logoAnimRef.current;
    ctx.drawImage(animated ? animated.anim.frameAt(now - animated.startedAt) : b.logoImg, logoX, 16 + yOffset, logoW, b.logoSize);
    ctx.globalAlpha = 1;
  }

  /** Where the logo is (or would be) drawn on a canvas of width w; null with no logo. */
  function logoBoxFor(w: number): Rect | null {
    const b = brandingRef.current;
    if (!b.logoImg) return null;
    const logoW = b.logoImg.naturalWidth * (b.logoSize / b.logoImg.naturalHeight);
    return { x: b.logoPosition === 'right' ? w - 16 - logoW : 16, y: 16, w: logoW, h: b.logoSize };
  }

  /** The TV news debate layout for this frame: headline on or off (empty text = no bar), logo avoided, and the ticker's strip kept free. */
  function newsDebateGeometry(w: number, h: number, count: number) {
    const reserve = brandingRef.current.newsText ? newsBarHeight(brandingRef.current.newsFontSize) : 0;
    return computeLayout('news-debate', w, h - reserve, count, { headline: headlineRef.current.trim().length > 0, logo: logoBoxFor(w) });
  }

  /**
   * The on-air date and time. Drawn on the scene (ctxRef.current: the shrunken picture's own layer while an ad shrinks it, so
   * it follows the picture and no ad hides it; otherwise the canvas itself), after the logo and before the name banner. It
   * keeps clear of the logo, the ticker and the Free plan's mark by stepping away from them (see layoutClock). `sceneBox` is
   * where the scene lands on the real canvas, so the ticker and the mark (real-canvas things) are mapped into scene space.
   */
  function drawClock(w: number, h: number, sceneBox: { x: number; y: number; w: number; h: number } | null) {
    const settings = clockRef.current;
    if (!settings.enabled) return;
    const avoid: Box[] = [];
    const b = brandingRef.current;
    const logoBox: Box | null = logoBoxFor(w);
    const toScene = (r: Box): Box => {
      if (!sceneBox) return r;
      const kx = w / sceneBox.w;
      const ky = h / sceneBox.h;
      return { x: (r.x - sceneBox.x) * kx, y: (r.y - sceneBox.y) * ky, w: r.w * kx, h: r.h * ky };
    };
    const tickerBar = b.newsText ? newsBarHeight(b.newsFontSize) : 0;
    if (tickerBar > 0) avoid.push(toScene({ x: 0, y: h - tickerBar, w, h: tickerBar }));
    if (showMarkRef.current) avoid.push(toScene(poweredByBox(w, h, tickerBar)));
    // The TV news debate headline bar (scene space, like the logo).
    if (layoutModeRef.current === 'news-debate') {
      const bar = newsDebateGeometry(w, h, 1).headline;
      if (bar) avoid.push(bar);
    }
    // The compact text goes under the logo (and always keeps clear of it); the pill keeps clear of it by stepping away.
    clockOverlayRef.current!.draw(ctxRef.current!, w, h, settings, clockNow(), avoid, undefined, logoBox);
  }

  function drawLowerThirdBanner(w: number, h: number, now: number, noTickerReserve = false) {
    const dt = lowerThirdFrameRef.current === null ? 0 : now - lowerThirdFrameRef.current;
    lowerThirdFrameRef.current = now;
    const allowed = canLowerThirdRef.current;
    lowerThirdProgressRef.current = stepLowerThirdProgress(lowerThirdProgressRef.current, allowed && lowerThirdLiveRef.current, dt);
    if (!allowed || lowerThirdProgressRef.current <= 0) return;
    const b = brandingRef.current;
    const reserve = b.newsText && !noTickerReserve ? newsBarHeight(b.newsFontSize) : 0;
    drawLowerThird(ctxRef.current!, w, h, lowerThirdRef.current, lowerThirdProgressRef.current, reserve);
  }

  function drawNewsline(w: number, h: number, now: number) {
    const b = brandingRef.current;
    if (!b.newsText) return;
    const ctx = ctxRef.current!;
    const theme = getTheme(themeIdRef.current);
    const fontSize = b.newsFontSize;
    const barH = newsBarHeight(fontSize);
    let barY = h - barH;
    const appearedAt = tickerAppearedAtRef.current;
    if (appearedAt !== null) {
      const t = Math.min((now - appearedAt) / ENTRANCE_MS, 1);
      const eased = easeOutCubic(t);
      barY = h - barH + (1 - eased) * barH; // slides up from fully below-frame into its resting position
      if (t >= 1) tickerAppearedAtRef.current = null;
    }
    ctx.fillStyle = theme.tickerBg;
    ctx.fillRect(0, barY, w, barH);

    ctx.font = `${fontSize}px sans-serif`;
    ctx.fillStyle = theme.tickerFg;
    ctx.textBaseline = 'middle';
    const textWidth = ctx.measureText(b.newsText).width;

    if (newsScrollXRef.current === null) newsScrollXRef.current = w;
    const dt = lastFrameTimeRef.current === null ? 0 : now - lastFrameTimeRef.current;
    lastFrameTimeRef.current = now;

    newsScrollXRef.current -= dt * 0.08;
    if (newsScrollXRef.current + textWidth < 0) newsScrollXRef.current = w;

    ctx.fillText(b.newsText, newsScrollXRef.current, barY + barH / 2);
  }

  /** Loads the person cut-out model once. On failure every cut-out is switched back off, with a message. */
  function ensureSegmenter(): Promise<PersonSegmenter | null> {
    if (segmenterRef.current) return Promise.resolve(segmenterRef.current);
    if (!segLoadRef.current) {
      setCutoutState('loading');
      setCutoutError(null);
      segLoadRef.current = createPersonSegmenter()
        .then((seg) => {
          segmenterRef.current = seg;
          setCutoutState('ready');
          return seg;
        })
        .catch((err: unknown) => {
          segLoadRef.current = null;
          const reason = err instanceof Error && err.message ? err.message : 'the model could not be loaded';
          setCutoutState('error');
          setCutoutError(reason);
          setStatus({ text: `Could not start the background cut-out (${reason}). Use a green screen instead.`, isError: true });
          participantsRef.current.forEach((p, id) => {
            if (p.chroma.mode !== 'person') return;
            p.chroma = normalizeChroma({ ...p.chroma, mode: 'color', enabled: false });
            if (id === 'local') persistHostChroma(p.chroma);
          });
          renderParticipantList();
          return null;
        });
    }
    return segLoadRef.current;
  }

  /** Keeps each cut-out person's mask fresh (about 15 times a second, slower if the computer struggles). */
  function updateMasks(now: number) {
    const seg = segmenterRef.current;
    if (!seg) return;
    participantsRef.current.forEach((p) => {
      const wanted = canChromaKeyRef.current && p.chroma.mode === 'person' && (p.chroma.enabled || p.segPreview);
      if (!wanted) {
        if (p.mask) p.mask = null;
        return;
      }
      if (p.videoEl.readyState < 2 || !p.videoEl.videoWidth || now - p.maskAt < segIntervalRef.current) return;
      p.maskAt = now;
      const t0 = performance.now();
      let raw: ReturnType<PersonSegmenter['segmentVideo']> = null;
      try {
        raw = seg.segmentVideo(p.videoEl);
      } catch {
        raw = null;
      }
      const ms = performance.now() - t0;
      // Adapt: when segmenting is slow, ask for fewer masks instead of dropping the broadcast's frame rate.
      segAvgMsRef.current = segAvgMsRef.current ? segAvgMsRef.current * 0.8 + ms * 0.2 : ms;
      segIntervalRef.current = Math.min(250, Math.max(66, segAvgMsRef.current * 2.5));
      segSamplesRef.current += 1;
      if (segSamplesRef.current >= SEG_SLOW_AFTER && segAvgMsRef.current > SEG_TOO_SLOW_MS) {
        // Each mask blocks the drawing, so a computer this slow would make the broadcast itself stutter: stop, and say so.
        segAvgMsRef.current = 0;
        segSamplesRef.current = 0;
        participantsRef.current.forEach((q, qid) => {
          if (q.chroma.mode !== 'person') return;
          q.chroma = normalizeChroma({ ...q.chroma, mode: 'color', enabled: false });
          q.mask = null;
          if (qid === 'local') persistHostChroma(q.chroma);
        });
        setStatus({ text: 'This computer is too slow for the background cut-out, so it was switched off to protect the stream. A green screen is lighter.', isError: true });
        renderParticipantList();
        return;
      }
      if (!raw) return;
      const prev = p.mask && p.mask.width === raw.width && p.mask.height === raw.height ? p.mask.data : null;
      p.mask = { data: smoothMask(prev, raw.data, prev), width: raw.width, height: raw.height };
    });
  }

  /** True when this person's green screen should be removed this frame (plan allows it, it is on, and the GPU can do it). */
  function isKeyed(p: Participant): boolean {
    if (!p.chroma.enabled || !canChromaKeyRef.current) return false;
    if (!p.keyer) p.keyer = new ChromaKeyer();
    // The person cut-out needs its first mask: until then the plain camera shows (no flash of an empty tile).
    return p.keyer.supported && (p.chroma.mode === 'color' || p.mask !== null);
  }

  /** Draws the person's own background picture "cover"-cropped into the rect. */
  function drawChromaBg(p: Participant, x: number, y: number, w: number, h: number) {
    const bg = p.chromaBg;
    if (!bg) return;
    const ctx = ctxRef.current!;
    const scale = Math.max(w / bg.canvas.width, h / bg.canvas.height);
    const sw = w / scale;
    const sh = h / scale;
    ctx.drawImage(bg.canvas, (bg.canvas.width - sw) / 2, (bg.canvas.height - sh) / 2, sw, sh, x, y, w, h);
  }

  /** Keys the video (cropped to `crop`) and draws the result into the rect; the removed colour is see-through. */
  function drawKeyedVideo(p: Participant, crop: { sx: number; sy: number; sw: number; sh: number }, x: number, y: number, w: number, h: number) {
    const k = Math.min(1, 1920 / Math.max(w, h));
    const out = p.chroma.mode === 'person' && p.mask ? p.keyer!.renderPerson(p.videoEl, crop, w * k, h * k, p.mask, p.chroma) : p.keyer!.render(p.videoEl, crop, w * k, h * k, p.chroma);
    if (out) ctxRef.current!.drawImage(out, x, y, w, h);
  }

  function drawCell(p: Participant, x: number, y: number, w: number, h: number, now: number, style?: TileStyle) {
    const ctx = ctxRef.current!;
    const vw = p.videoEl.videoWidth;
    const vh = p.videoEl.videoHeight;
    const keyed = vw > 0 && vh > 0 && isKeyed(p);
    if (style) {
      // Framed layouts: a rounded tile that the video fills (cropped, not letterboxed).
      // A keyed person without a picture of their own has no card: the canvas style / wallpaper shows through.
      const radius = Math.round(Math.min(w, h) * 0.04 * style.theme.radius);
      const card = !keyed || !!p.chromaBg;
      if (card) {
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.35)';
        ctx.shadowBlur = Math.max(6, h * 0.02);
        ctx.shadowOffsetY = Math.max(2, h * 0.006);
        ctx.fillStyle = style.theme.cardBg;
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, radius);
        ctx.fill();
        ctx.restore();
      }
      if (vw > 0 && vh > 0) {
        const scale = Math.max(w / vw, h / vh);
        const sw = w / scale;
        const sh = h / scale;
        ctx.save();
        if (card) {
          ctx.beginPath();
          ctx.roundRect(x, y, w, h, radius);
          ctx.clip();
        }
        if (keyed) {
          drawChromaBg(p, x, y, w, h);
          drawKeyedVideo(p, { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh }, x, y, w, h);
        } else {
          ctx.drawImage(p.videoEl, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x, y, w, h);
        }
        ctx.restore();
      }
      if (card) {
        ctx.strokeStyle = style.theme.border;
        ctx.lineWidth = Math.max(2, h * 0.003);
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, radius);
        ctx.stroke();
      }
    } else if (vw > 0 && vh > 0) {
      // "Contain" fit (like CSS object-fit: contain): scale the video's
      // native aspect ratio to fit entirely within the cell, centered, so
      // it's never stretched/squished -- any leftover space is left
      // undrawn, which naturally letterboxes/pillarboxes to the black
      // background the frame loop already filled behind everything.
      const scale = Math.min(w / vw, h / vh);
      const drawW = vw * scale;
      const drawH = vh * scale;
      const drawX = x + (w - drawW) / 2;
      const drawY = y + (h - drawH) / 2;
      if (keyed) {
        // Their own picture fills the whole cell; the keyed person stands in the contain-fit area.
        drawChromaBg(p, x, y, w, h);
        drawKeyedVideo(p, { sx: 0, sy: 0, sw: vw, sh: vh }, drawX, drawY, drawW, drawH);
      } else {
        ctx.drawImage(p.videoEl, drawX, drawY, drawW, drawH);
      }
    }
    // else: video metadata not loaded yet -- skip drawing this frame rather
    // than stretching to fill or drawing garbage.

    // News-room-style lower third: a colored accent bar + dark name plate,
    // sliding in from the left over the tile's first ENTRANCE_MS*1.25ms --
    // slightly slower than the logo/ticker so a packed grid of simultaneous
    // joins doesn't read as everything popping in at once.
    const fontSize = brandingRef.current.nameFontSize;
    const margin = Math.max(6, Math.min(14, w * 0.03));
    const boxH = Math.min(h - margin, fontSize + 16);
    const slideDuration = ENTRANCE_MS * 1.25;
    const t = Math.min((now - p.joinedAt) / slideDuration, 1);
    const eased = easeOutCubic(t);

    if (boxH > 12 && w > 60 && style?.nameLabel !== false) {
      const radius = boxH / 2;
      const badgeD = boxH - 8;
      const padX = 4;
      const textGap = 8;
      const maxPlateW = w - margin * 2;
      ctx.font = `600 ${fontSize}px sans-serif`;
      const maxTextW = Math.max(0, maxPlateW - padX * 2 - badgeD - textGap - radius / 2);
      let label = p.displayName;
      if (ctx.measureText(label).width > maxTextW) {
        while (label.length > 1 && ctx.measureText(label + '\u2026').width > maxTextW) label = label.slice(0, -1);
        label += '\u2026';
      }
      const plateW = Math.min(maxPlateW, padX * 2 + badgeD + textGap + ctx.measureText(label).width + radius / 2);
      const plateX = x + margin;
      const plateY = y + h - boxH - margin;

      ctx.save();
      ctx.globalAlpha = eased;
      ctx.translate((1 - eased) * -Math.min(w, 120), 0);

      // Soft drop shadow + translucent dark pill
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = 'rgba(15,15,25,0.78)';
      ctx.beginPath();
      ctx.roundRect(plateX, plateY, plateW, boxH, radius);
      ctx.fill();
      ctx.shadowColor = 'transparent';

      // Gradient initial badge
      const cx = plateX + padX + badgeD / 2;
      const cy = plateY + boxH / 2;
      const grad = ctx.createLinearGradient(cx - badgeD / 2, cy - badgeD / 2, cx + badgeD / 2, cy + badgeD / 2);
      grad.addColorStop(0, style ? style.theme.accent : LOWER_THIRD_ACCENT);
      grad.addColorStop(1, style ? style.theme.accent2 : '#ec4899');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, badgeD / 2, 0, Math.PI * 2);
      ctx.fill();

      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fff';
      ctx.font = `700 ${Math.round(fontSize * 0.85)}px sans-serif`;
      ctx.fillText((Array.from(p.displayName.trim())[0] ?? '?').toUpperCase(), cx, cy + 0.5);

      ctx.textAlign = 'left';
      ctx.font = `600 ${fontSize}px sans-serif`;
      ctx.fillText(label, plateX + padX + badgeD + textGap, cy + 0.5);
      ctx.restore();
    }
  }

  function drawGrid(entries: Participant[], w: number, h: number, now: number) {
    // Landscape: as many columns as rows or more (unchanged). A vertical canvas stacks instead, so two people
    // are one above the other rather than two slim columns.
    const portrait = h > w;
    const cols = portrait ? Math.ceil(entries.length / Math.ceil(Math.sqrt(entries.length))) : Math.ceil(Math.sqrt(entries.length));
    const rows = Math.ceil(entries.length / cols);
    const cellW = w / cols;
    const cellH = h / rows;
    entries.forEach((p, i) => {
      drawCell(p, (i % cols) * cellW, Math.floor(i / cols) * cellH, cellW, cellH, now);
    });
  }

  function drawSpotlight(entries: Participant[], w: number, h: number, now: number) {
    const pinnedId = pinnedIdRef.current;
    const pinnedIdx = pinnedId ? entries.findIndex((p) => p.id === pinnedId) : -1;
    const ordered =
      pinnedIdx > 0
        ? [entries[pinnedIdx], ...entries.slice(0, pinnedIdx), ...entries.slice(pinnedIdx + 1)]
        : entries;

    drawCell(ordered[0], 0, 0, w, h, now);
    const thumbSize = w / 6;
    ordered.slice(1).forEach((p, i) => {
      drawCell(p, w - thumbSize - 8, 8 + i * (thumbSize * 0.6 + 8), thumbSize, thumbSize * 0.6, now);
    });
  }

  /** The slide area of a framed layout: the screen share when one is active, else the current slideshow image. */
  function drawSlideArea(rect: Rect, screen: Participant | null, theme: CanvasTheme) {
    const ctx = ctxRef.current!;
    const radius = Math.round(Math.min(rect.w, rect.h) * 0.03 * theme.radius);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = Math.max(6, rect.h * 0.02);
    ctx.shadowOffsetY = Math.max(2, rect.h * 0.006);
    ctx.fillStyle = theme.cardBg;
    ctx.beginPath();
    ctx.roundRect(rect.x, rect.y, rect.w, rect.h, radius);
    ctx.fill();
    ctx.restore();

    const fitInto = (srcW: number, srcH: number, draw: (x: number, y: number, w: number, h: number) => void) => {
      const scale = Math.min(rect.w / srcW, rect.h / srcH);
      const dw = srcW * scale;
      const dh = srcH * scale;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(rect.x, rect.y, rect.w, rect.h, radius);
      ctx.clip();
      draw(rect.x + (rect.w - dw) / 2, rect.y + (rect.h - dh) / 2, dw, dh);
      ctx.restore();
    };

    const slide = slidesRef.current[slideIndexRef.current];
    if (screen && screen.videoEl.videoWidth > 0) {
      fitInto(screen.videoEl.videoWidth, screen.videoEl.videoHeight, (x, y, w, h) => ctx.drawImage(screen.videoEl, x, y, w, h));
    } else if (slide) {
      fitInto(slide.canvas.width, slide.canvas.height, (x, y, w, h) => ctx.drawImage(slide.canvas, x, y, w, h));
    } else {
      ctx.save();
      ctx.fillStyle = theme.fg;
      ctx.globalAlpha = 0.55;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const base = Math.min(rect.w, rect.h); // = rect.h on a landscape card; the width on a tall vertical one
      const maxW = rect.w * 0.9;
      ctx.font = `600 ${Math.round(base * 0.07)}px system-ui, sans-serif`;
      ctx.fillText('Slides', rect.x + rect.w / 2, rect.y + rect.h / 2 - base * 0.04, maxW);
      ctx.font = `400 ${Math.round(base * 0.04)}px system-ui, sans-serif`;
      ctx.fillText('Add images in the Slides panel, or share your screen', rect.x + rect.w / 2, rect.y + rect.h / 2 + base * 0.05, maxW);
      ctx.restore();
    }
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = Math.max(2, Math.min(rect.w, rect.h) * 0.003);
    ctx.beginPath();
    ctx.roundRect(rect.x, rect.y, rect.w, rect.h, radius);
    ctx.stroke();
  }

  function drawFramed(layout: LayoutId, entries: Participant[], w: number, h: number, now: number) {
    const def = LAYOUT_BY_ID[layout];
    const theme = getTheme(themeIdRef.current);
    // Tiles stop above the ticker bar when one is showing.
    const reserve = brandingRef.current.newsText ? newsBarHeight(brandingRef.current.newsFontSize) : 0;
    const screen = def.hasSlide ? (entries.find((p) => p.id === SCREEN_SHARE_ID) ?? null) : null;
    const people = orderPeople(
      layout,
      def.hasSlide ? entries.filter((p) => p.id !== SCREEN_SHARE_ID) : entries,
      pinnedIdRef.current,
    );
    // The 4-to-8 panel layouts arrange themselves for the number of people actually on stage.
    const geo = layout === 'news-debate' ? newsDebateGeometry(w, h, people.length) : computeLayout(layout, w, h - reserve, people.length);
    if (geo.slide) drawSlideArea(geo.slide, screen, theme);
    const style: TileStyle = { fit: 'cover', radius: theme.radius, theme, ...(geo.nameBars ? { nameLabel: false } : {}) };
    const ctx = ctxRef.current!;
    if (geo.headline) drawHeadlineBar(ctx, geo.headline, headlineRef.current.trim(), theme);
    people.slice(0, geo.people.length).forEach((p, i) => {
      const t = geo.people[i];
      const bar = geo.nameBars?.[i];
      if (bar) {
        // A see-through (keyed, no picture of its own) tile has no card, so the bar must not reach up behind it.
        const seeThrough = !!p.videoEl.videoWidth && isKeyed(p) && !p.chromaBg;
        drawNameBar(ctx, bar, p.displayName, theme, seeThrough ? 0 : Math.round(Math.min(t.w, t.h) * 0.04 * theme.radius) + 1);
      }
      drawCell(p, t.x, t.y, t.w, t.h, now, style);
    });
  }

  /** Snapshots the current canvas so the next frame's content can crossfade
   * in over it instead of hard-cutting -- called right before a layout (or
   * scene, which applies a layout internally) change is applied. */
  function beginTransition() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!transitionCanvasRef.current) {
      transitionCanvasRef.current = document.createElement('canvas');
    }
    const tCanvas = transitionCanvasRef.current;
    tCanvas.width = canvas.width;
    tCanvas.height = canvas.height;
    tCanvas.getContext('2d')!.drawImage(canvas, 0, 0);
    transitionStateRef.current = { startedAt: performance.now() };
  }

  function startDrawLoop() {
    if (drawingRef.current) return;
    drawingRef.current = true;

    function frame(now: number) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      // Lazily (re-)acquired here rather than in a one-time mount effect:
      // startDrawLoop() is kicked off from the stream-loading effect, which
      // runs while the page is still showing "Loading…" -- the <canvas>
      // element (gated on that same loading state) doesn't exist in the
      // DOM yet at that point, so an effect that only ever runs once on
      // mount grabs a null context and never retries. This self-heals the
      // moment the real canvas actually mounts.
      if (ctxRef.current && ctxRef.current.canvas !== canvas) ctxRef.current = null; // left on the offscreen scene canvas by a frame that threw
      if (!ctxRef.current) {
        ctxRef.current = canvas.getContext('2d');
      }
      const ctx = ctxRef.current;
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;
      updateMasks(now);

      const entries = [...participantsRef.current.values()].filter(
        (p) => p.videoEl.readyState >= 2 && p.onStage,
      );
      const entriesKey = entries.map((p) => p.id).join(',');
      if (lastEntriesKeyRef.current !== '' && entriesKey !== lastEntriesKeyRef.current) {
        // Snapshot BEFORE the black fill below overwrites it -- at this
        // point the canvas still holds exactly what last frame drew.
        beginTransition();
      }
      lastEntriesKeyRef.current = entriesKey;

      paintBackground(ctx, getTheme(themeIdRef.current), w, h);
      const wp = wallpaperRef.current;
      if (wp) {
        const ws = wallpaperSettingsRef.current;
        paintWallpaper(ctx, wp, w, h, ws.x, ws.y, ws.dim);
      }

      // Ads step first, so the scene knows how much room they leave (the picture shrinks while an ad shows).
      const tickerBar = brandingRef.current.newsText ? newsBarHeight(brandingRef.current.newsFontSize) : 0;
      const adLayer = adLayerRef.current;
      adLayer?.step(w, h, now, tickerBar, showMarkRef.current);
      const sceneBox = adLayer ? adLayer.sceneRect(w, h) : null;
      const realCtx = ctx;
      let sceneCtx = ctx;
      // An L-shaped frame is the base layer: drawn full-frame now, the scene then goes into its window on top.
      const frameOn = !!adLayer && adLayer.frameActive();
      if (frameOn) adLayer!.paintBase(realCtx, now);
      if (sceneBox) {
        let off = sceneCanvasRef.current;
        if (!off) off = sceneCanvasRef.current = document.createElement('canvas');
        if (off.width !== w || off.height !== h) {
          off.width = w;
          off.height = h;
        }
        sceneCtx = off.getContext('2d')!;
        sceneCtx.clearRect(0, 0, w, h);
        if (frameOn) {
          // Inside a frame the picture carries its own background and wallpaper (the frame graphic covers the full-frame ones).
          paintBackground(sceneCtx, getTheme(themeIdRef.current), w, h);
          if (wp) {
            const ws = wallpaperSettingsRef.current;
            paintWallpaper(sceneCtx, wp, w, h, ws.x, ws.y, ws.dim);
          }
        }
        ctxRef.current = sceneCtx; // every scene draw function paints on ctxRef.current
      }

      const layout = layoutModeRef.current;
      if (isFramedLayout(layout)) {
        // A slide layout is still worth drawing with nobody on camera (the slides are the content).
        if (entries.length > 0 || LAYOUT_BY_ID[layout].hasSlide) drawFramed(layout, entries, w, h, now);
        else drawBrandSlide(w, h, now);
      } else if (entries.length > 0) {
        if (layout === 'spotlight') drawSpotlight(entries, w, h, now);
        else drawGrid(entries, w, h, now);
      } else {
        drawBrandSlide(w, h, now);
      }

      drawLogo(now);
      drawClock(w, h, sceneBox);
      if (sceneBox) {
        // Scene done: the logo and name banner are part of it. Put the shrunken scene on the real canvas; the ticker stays at the bottom edge.
        drawLowerThirdBanner(w, h, now, true);
        ctxRef.current = realCtx;
        realCtx.drawImage(sceneCanvasRef.current!, 0, 0, w, h, sceneBox.x, sceneBox.y, sceneBox.w, sceneBox.h);
        drawNewsline(w, h, now);
      } else {
        drawNewsline(w, h, now);
        drawLowerThirdBanner(w, h, now);
      }
      // Ads sit above everything but the Free plan's mark (so no ad ever hides it).
      adLayer?.paint(realCtx, now);
      // The QR code is an overlay on top of the scene and the ads, below the Free plan's mark; it steps clear of the mark and the ticker.
      const qrNow = qrDrawRef.current;
      if (qrNow.shown && qrNow.matrix) {
        const reserve = brandingRef.current.newsText ? newsBarHeight(brandingRef.current.newsFontSize) : 0;
        drawQr(realCtx, qrNow.matrix, qrRect(w, h, qrNow.corner, qrNow.size, reserve, showMarkRef.current ? poweredByBox(w, h, reserve) : null));
      }
      if (showMarkRef.current) {
        if (!brandImgRef.current) {
          const mark = new Image();
          mark.src = '/logo.png';
          brandImgRef.current = mark;
        }
        const b = brandingRef.current;
        drawPoweredBy(ctx, w, h, brandImgRef.current, b.newsText ? newsBarHeight(b.newsFontSize) : 0);
      }

      const transition = transitionStateRef.current;
      if (transition) {
        const TRANSITION_MS = 350;
        const elapsed = now - transition.startedAt;
        if (elapsed < TRANSITION_MS && transitionCanvasRef.current) {
          const eased = easeOutCubic(elapsed / TRANSITION_MS);
          ctx.globalAlpha = 1 - eased;
          ctx.drawImage(transitionCanvasRef.current, 0, 0, w, h);
          ctx.globalAlpha = 1;
        } else {
          transitionStateRef.current = null;
        }
      }

    }

    // Visible tab: rAF (vsync-aligned). Hidden tab: rAF is paused by the
    // browser, so the worker's ticks drive the same frame() instead.
    const gen = ++drawGenRef.current;
    // Not keyed on document.hidden alone: a covered/minimized window can be
    // throttled before (or without) the page reporting itself hidden, so
    // the worker also steps in whenever rAF simply hasn't fired recently.
    let lastRafAt = performance.now();
    const raf = (t: number) => {
      if (gen !== drawGenRef.current) return;
      lastRafAt = performance.now();
      frame(t);
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);

    const worker = createTickWorker();
    tickWorkerRef.current = worker;
    if (worker) {
      worker.onmessage = (e: MessageEvent<string>) => {
        if (e.data === 'draw' && (document.hidden || performance.now() - lastRafAt > 100)) frame(performance.now());
        else if (e.data === 'key') forceKeyFrameRef.current?.();
      };
      worker.postMessage('start');
    }
  }

  // ---- Guest signaling ---------------------------------------------------

  const handleGuestOffer = useCallback(async (fromSocketId: string, offer: RTCSessionDescriptionInit) => {
    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    const videoEl = document.createElement('video');
    videoEl.muted = true;
    videoEl.autoplay = true;
    videoEl.playsInline = true;

    const displayName = pendingDisplayNamesRef.current.get(fromSocketId) || 'Guest';
    pendingDisplayNamesRef.current.delete(fromSocketId);
    participantsRef.current.set(fromSocketId, {
      id: fromSocketId,
      pc,
      videoEl,
      displayName,
      videoTrack: null,
      audioTrack: null,
      audioEnabled: true,
      videoEnabled: true,
      joinedAt: performance.now(),
      onStage: true,
      chroma: { ...DEFAULT_CHROMA },
      chromaBg: null,
      keyer: null,
      mask: null,
      maskAt: 0,
      segPreview: false,
    });
    renderParticipantList();

    pc.ontrack = (event) => {
      const p = participantsRef.current.get(fromSocketId);
      // Their media is here: swap the "requesting their video…" message for a final one.
      setStatus((cur) => (cur?.text.startsWith(`${displayName} joined — requesting`) ? { text: `${displayName} is connected.`, isError: false } : cur));
      if (event.track.kind === 'video') {
        videoEl.srcObject = event.streams[0];
        videoEl.play().catch(() => {});
        if (p) {
          p.videoTrack = event.track;
          event.track.enabled = p.videoEnabled;
        }
      } else if (event.track.kind === 'audio') {
        connectAudioTrack(fromSocketId, event.track);
        if (p) {
          p.audioTrack = event.track;
          event.track.enabled = p.audioEnabled;
        }
      }
      renderParticipantList();
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        socketRef.current?.emit('signal', { to: fromSocketId, type: 'ice-candidate', payload: event.candidate });
      }
    };

    // Renegotiation: fires only if the host's own camera starts (see
    // startCamera's addHostTracksTo loop) after this guest already
    // connected -- addTrack on an already-stable connection queues this
    // event, which we answer with a fresh offer on the SAME connection.
    // The only place in this file a connection is renegotiated rather than
    // negotiated once via a single offer/answer round.
    pc.onnegotiationneeded = async () => {
      try {
        const renegotiationOffer = await pc.createOffer();
        await pc.setLocalDescription(renegotiationOffer);
        socketRef.current?.emit('signal', { to: fromSocketId, type: 'offer', payload: renegotiationOffer });
      } catch (err) {
        console.warn('Renegotiation failed for guest', fromSocketId, err);
      }
    };

    // Diagnostic: this is a direct P2P connection -- now TURN-backed (see
    // iceServersRef) after this exact gap caused a guest behind a NAT/
    // firewall STUN alone can't traverse to silently never show up, with
    // nothing in the UI distinguishing that from "just slow". Kept after
    // adding TURN as an ongoing health signal, not just removed now that
    // the likely cause is fixed. Previously only console.log'd (invisible
    // once the session's over); also reported to the server so a stuck/
    // failed connection actually shows up in production logs after the
    // fact, not just in a console nobody was watching live.
    const reportRtcState = () => {
      console.log(
        `[guest ${fromSocketId}] ICE connection state: ${pc.iceConnectionState}, connection state: ${pc.connectionState}`,
      );
      socketRef.current?.emit('rtc-state', {
        about: fromSocketId,
        iceConnectionState: pc.iceConnectionState,
        connectionState: pc.connectionState,
      });
    };
    pc.oniceconnectionstatechange = reportRtcState;
    pc.onconnectionstatechange = reportRtcState;

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    // Added here, before the answer -- if the host's camera is already
    // running, this reuses the recvonly transceivers WebRTC auto-created
    // from the guest's offer (flipping them to sendrecv) so the guest
    // starts receiving the host's video/audio in this SAME initial
    // negotiation round, instead of a separate renegotiation right after.
    addHostTracksTo(pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socketRef.current?.emit('signal', { to: fromSocketId, type: 'answer', payload: answer });
  }, []);

  function connectSignaling(streamRow: Stream, hostToken: string) {
    const socket = io('/studio', {
      auth: {
        role: 'host',
        sessionId: streamRow.studioSessionId,
        hostToken,
        displayName: 'Host',
      },
    });
    socketRef.current = socket;

    socket.on('joined', () => setStatus((cur) => (cur?.warn ? cur : { text: 'Connected to the studio as host.', isError: false })));

    socket.on('disconnect', (reason) => {
      if (endingStreamRef.current) return;
      setStatus({ text: `Lost connection to studio signaling (${reason}) — reconnecting…`, isError: true });
    });
    socket.on('connect_error', (err) => {
      setStatus({ text: `Signaling connection failed: ${err.message}`, isError: true });
    });

    socket.on('peer-joined', ({ socketId, displayName }: { socketId: string; displayName: string }) => {
      const joiningText = `${displayName} joined — requesting their video…`;
      setStatus({ text: joiningText, isError: false });
      // This message used to stay forever (nothing replaced it once the video arrived), so it kept a loader on
      // screen. It is replaced when their media arrives (ontrack), and here as a fallback if it never does.
      setTimeout(() => setStatus((cur) => (cur?.text === joiningText ? { text: `${displayName} joined.`, isError: false } : cur)), 15_000);
      // The server replays every already-connected guest to a (re)connecting
      // host. A guest we still hold a healthy connection to (just a
      // signaling blip) must be left alone; a dead or missing one (host
      // reloaded) gets a fresh offer.
      const existing = participantsRef.current.get(socketId);
      if (existing?.pc && !['failed', 'closed', 'disconnected'].includes(existing.pc.connectionState)) return;
      existing?.pc?.close();
      pendingDisplayNamesRef.current.set(socketId, displayName || 'Guest');
      socket.emit('signal', { to: socketId, type: 'request-offer', payload: { displayName: 'Host' } });
    });

    socket.on('peer-left', ({ socketId }: { socketId: string }) => {
      const p = participantsRef.current.get(socketId);
      if (p) {
        p.pc?.close();
        p.keyer?.dispose();
        participantsRef.current.delete(socketId);
        renderParticipantList();
      }
      pendingDisplayNamesRef.current.delete(socketId);
      removeParticipantAudio(socketId);
    });

    socket.on('signal', async (msg: { from: string; type: string; payload: unknown }) => {
      if (msg.type === 'offer') {
        await handleGuestOffer(msg.from, msg.payload as RTCSessionDescriptionInit);
      } else if (msg.type === 'answer') {
        // Only ever a renegotiation answer -- see handleGuestOffer's
        // onnegotiationneeded, the one case where this file sends an
        // offer to (rather than receives one from) a guest.
        const p = participantsRef.current.get(msg.from);
        if (p?.pc) {
          try {
            await p.pc.setRemoteDescription(new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit));
          } catch (err) {
            console.warn('Failed to apply a renegotiation answer from a guest', err);
          }
        }
      } else if (msg.type === 'ice-candidate') {
        const p = participantsRef.current.get(msg.from);
        if (p?.pc) {
          try {
            await p.pc.addIceCandidate(new RTCIceCandidate(msg.payload as RTCIceCandidateInit));
          } catch (err) {
            console.warn('Failed to add ICE candidate from guest', err);
          }
        }
      }
    });

    socket.on('error', (err: Error) => setStatus({ text: `Error: ${err.message}`, isError: true }));

    // Support remote control: trusted ONLY because it arrives on this authenticated host socket from the server, which
    // validates the support session and the command whitelist and never relays anything a guest emits.
    socket.on('support:state-request', () => supportHandlersRef.current?.request());
    // The server says whether any support socket is watching: snapshots are published only then.
    socket.on('support:watching', (m: { on?: boolean }) => {
      supportWatchingRef.current = m?.on === true;
      if (supportWatchingRef.current) supportHandlersRef.current?.request();
    });
    socket.on('support:command', (cmd: unknown) => supportHandlersRef.current?.command(cmd));
  }

  // ---- 1. Load the stream, then connect signaling + start the draw loop ----

  useEffect(() => {
    if (!streamId) {
      setLoading(false);
      setLoadError('Missing streamId in the URL.');
      return;
    }

    let cancelled = false;

    // Fired in parallel with the stream/host-token load below, not chained
    // after it -- so iceServersRef is as likely as possible to already be
    // populated with real TURN credentials by the time a guest's offer
    // actually arrives. Never blocks stream loading on this: if it's slow
    // or fails, every RTCPeerConnection in this file just falls back to
    // DEFAULT_ICE_SERVERS (STUN-only) instead.
    getTurnCredentials()
      .then((res) => {
        if (!cancelled && res.iceServers?.length) iceServersRef.current = res.iceServers;
      })
      .catch(() => {});

    (async () => {
      try {
        const streamRow = await getStream(streamId);
        if (!streamRow.studioSessionId) throw new Error('This stream has no studio session.');

        const { token: hostToken } = await mintHostToken(streamRow.studioSessionId);
        if (cancelled) return;

        const saved = loadPersisted(streamRow.id);
        if (isLayoutId(saved.layoutMode)) {
          layoutModeRef.current = saved.layoutMode;
          setLayoutMode(saved.layoutMode);
        }
        if (saved.themeId && saved.themeId in THEME_BY_ID) {
          themeIdRef.current = saved.themeId;
          setThemeIdState(saved.themeId);
        }
        if (saved.resolution && saved.resolution in RESOLUTIONS) setResolutionState(saved.resolution);
        if (saved.qr && typeof saved.qr.text === 'string') setQrState({ ...DEFAULT_QR, ...saved.qr });
        if (typeof saved.liveSince === 'number') setLiveSince(saved.liveSince);
        if (saved.picturePriority === 'maintain-resolution') {
          picturePriorityRef.current = 'maintain-resolution';
          setPicturePriorityState('maintain-resolution');
        }
        if (saved.branding) {
          // Merged over the defaults so a state saved before a field existed (newsFontSize) still loads.
          const merged: Branding = { ...DEFAULT_BRANDING, ...saved.branding };
          Object.assign(brandingRef.current, merged);
          setBranding(merged);
          if (saved.branding.newsText) tickerAppearedAtRef.current = performance.now();
        }
        if (saved.scenes) setScenes(saved.scenes);
        if (saved.lowerThird) {
          const lt = normalizeLowerThird(saved.lowerThird);
          lowerThirdRef.current = lt;
          setLowerThirdState(lt);
        }
        if (saved.lowerThirdPresets) setLowerThirdPresets(normalizePresets(saved.lowerThirdPresets));
        if (typeof saved.headline === 'string') {
          headlineRef.current = saved.headline.slice(0, HEADLINE_MAX_LENGTH);
          setHeadlineState(headlineRef.current);
        }
        if (saved.chroma) hostChromaRef.current.settings = normalizeChroma(saved.chroma);
        const savedBg = loadSavedChromaBg(streamRow.id);
        if (savedBg) {
          wallpaperFromDataUrl(savedBg.dataUrl, savedBg.name, savedBg.width, savedBg.height)
            .then((bg) => {
              if (cancelled) return;
              hostChromaRef.current.bg = bg;
              hostChromaRef.current.bgData = savedBg;
              const local = participantsRef.current.get('local');
              if (local) {
                local.chromaBg = bg;
                renderParticipantList();
              }
            })
            .catch(() => saveChromaBg(streamRow.id, null));
        }
        if (saved.logoDataUrl) {
          const img = new Image();
          img.onload = () => {
            brandingRef.current.logoImg = img;
            logoAppearedAtRef.current = performance.now();
          };
          img.src = saved.logoDataUrl;
          if (saved.logoDataUrl.startsWith('data:image/gif')) {
            void fetch(saved.logoDataUrl).then((r) => r.blob()).then(startLogoAnimation).catch(() => undefined);
          }
        }

        if (saved.clock) {
          // A clock saved before the compact style existed has no style/alternate: it was a pill with both texts on one line, so it stays that way.
          const restored = normalizeClock(saved.clock, LEGACY_CLOCK_LOOK);
          clockRef.current = restored;
          setClockState(restored);
          setClockKitId(typeof saved.clockKitId === 'string' ? saved.clockKitId : null);
        }

        restoreAds(streamRow.id, saved.ads, saved.adsMore);
        if (typeof saved.adsShrink === 'boolean') {
          adLayerRef.current?.setShrink(saved.adsShrink);
          setAdsShrinkState(saved.adsShrink);
        }

        const savedWp = loadPersistedWallpaper(streamRow.id);
        if (savedWp) {
          wallpaperFromDataUrl(savedWp.dataUrl, savedWp.name, savedWp.width, savedWp.height)
            .then((wp) => {
              if (cancelled) return;
              wallpaperRef.current = wp;
              wallpaperDataUrlRef.current = savedWp.dataUrl;
              wallpaperSettingsRef.current = { x: savedWp.focusX, y: savedWp.focusY, dim: savedWp.dim };
              setWallpaperState({ name: wp.name, width: wp.width, height: wp.height });
              setWallpaperFocusState({ x: savedWp.focusX, y: savedWp.focusY });
              setWallpaperDimState(savedWp.dim);
            })
            .catch(() => savePersistedWallpaper(streamRow.id, null));
        }

        hostTokenRef.current = hostToken;
        streamTitleRef.current = streamRow.title ?? '';
        streamIdRef.current = streamRow.id;
        setStream(streamRow);
        setLoading(false);

        connectSignaling(streamRow, hostToken);
        startDrawLoop();

        // Platform per destination isn't on the stream/status response
        // itself (only platformConnectionId) -- resolve it client-side
        // against the account's connections, same approach as
        // StreamDetailPage.
        listConnections()
          .then((conns) => setConnectionById(new Map(conns.map((c) => [c.id, c]))))
          .catch(() => {});
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          setNeedsLogin(true);
        } else {
          setLoadError(err instanceof Error ? err.message : 'Failed to load stream.');
        }
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      socketRef.current?.disconnect();
      socketRef.current = null;
      // Stop this mount's draw loop + worker (a re-mount, e.g. React
      // StrictMode's, starts its own fresh pair).
      drawGenRef.current++;
      drawingRef.current = false;
      tickWorkerRef.current?.terminate();
      tickWorkerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamId]);

  // Destination status (our own LIVE/FAILED/etc. status AND, where the
  // provider supports it, the platform's own real lifecycle status -- see
  // StreamsService.getStatus server-side for why both matter) -- polled
  // independently of the WHIP/signaling setup above so it keeps refreshing
  // for as long as this page is open, including before the host has
  // actually gone live yet.
  useEffect(() => {
    if (!streamId) return;
    let cancelled = false;

    const poll = () => {
      getStreamStatus(streamId)
        .then((s) => {
          if (!cancelled) setDestinations(s.destinations);
        })
        .catch(() => {});
    };
    poll();
    const interval = setInterval(poll, DESTINATION_STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [streamId]);

  useEffect(() => {
    if (!stream) return;
    savePersisted(stream.id, { layoutMode, resolution, picturePriority, branding, themeId, scenes });
  }, [stream, layoutMode, resolution, picturePriority, branding, themeId, scenes]);

  useEffect(() => () => clearLowerThirdTimer(), []);

  // Plan quality cap: fetch once, and pull a saved/default resolution down to it.
  useEffect(() => {
    getMyLimits()
      .then((l) => {
        setMaxResolution(l.maxResolution);
        setCanRecord(!!l.canRecord);
        setMaxGuests(typeof l.maxGuests === 'number' ? l.maxGuests : null);
        canChromaKeyRef.current = !!l.canChromaKey;
        setCanChromaKey(!!l.canChromaKey);
        canLowerThirdRef.current = !!l.canLowerThird;
        showMarkRef.current = !!l.watermark;
        setAdsPlan(l.watermark ? 'free' : 'custom');
        adLayerRef.current?.setFreePlan(!!l.watermark);
        setCanLowerThird(!!l.canLowerThird);
        setCanBrandLibrary((l.assetStorageMb ?? 0) > 0);
        setResolutionState((r) => (RESOLUTION_ORDER.indexOf(r) > RESOLUTION_ORDER.indexOf(l.maxResolution) ? l.maxResolution : r));
      })
      .catch(() => {});
  }, []);

  // Saved brand kits (paid plans keep their library in the account; Free has none).
  useEffect(() => {
    listBrandKits()
      .then((k) => setBrandKits(k))
      .catch(() => {})
      .finally(() => setBrandKitsLoaded(true));
  }, []);

  // Once per stream: restore the kit this stream used, or on a stream's first open apply the kit of its
  // destination channel/page (else the account default). Anything the host set by hand is never overwritten.
  useEffect(() => {
    if (!stream || !brandKitsLoaded || kitInitRef.current) return;
    kitInitRef.current = true;
    if (brandKits.length === 0) return;
    const saved = loadPersisted(stream.id);
    const byId = (id: string | null | undefined) => brandKits.find((k) => k.id === id) ?? null;
    if (saved.brandKitId === null) return; // the host chose "manual"
    if (typeof saved.brandKitId === 'string') {
      const kit = byId(saved.brandKitId);
      if (!kit) return;
      // The kit was picked for this stream (New stream form, a preset) or a first apply never finished (the host left
      // early, a file failed to load): apply it in full, ads included. Otherwise this is a reload.
      if (saved.kitPending) {
        void applyBrandKit(kit);
        return;
      }
      setActiveKitId(kit.id);
      // The clock follows the kit while it is still "from the kit" (so editing the kit reaches the stream), and an undecided stream
      // (opened before the clock existed) takes the kit's once the kit turns it on. A clock the host set by hand is never touched.
      if (saved.clock ? saved.clockKitId === kit.id : kit.clockEnabled) applyKitClock(kit);
      // Big pictures are not kept in the browser: fetch them again so a reload keeps the look.
      const set = kitSetFor(kit, stream.orientation ?? 'landscape');
      const missingLogo = !!set.logoAssetId && !saved.logoDataUrl;
      const missingWall = !!set.wallpaperAssetId && !loadPersistedWallpaper(stream.id);
      if (missingLogo || missingWall) void applyBrandKit(kit, { silent: true });
      return;
    }
    const handled = Object.keys(saved).length > 0 && (saved.logoDataUrl || loadPersistedWallpaper(stream.id));
    if (handled) return; // an older stream the host already styled by hand
    const connectionIds = new Set((stream.destinations ?? []).map((d) => d.platformConnectionId));
    const kit = brandKits.find((k) => k.connectionIds.some((c) => connectionIds.has(c))) ?? brandKits.find((k) => k.isDefault) ?? null;
    if (kit) void applyBrandKit(kit);
  }, [stream, brandKitsLoaded, brandKits]);

  // ---- 2. Actions exposed to the page ----------------------------------

  // ---- Camera and microphone choice ---------------------------------------

  const refreshDevices = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const all = await navigator.mediaDevices.enumerateDevices();
      const cams = normaliseDevices(all, 'videoinput');
      const mics = normaliseDevices(all, 'audioinput');
      devicesRef.current = { cams, mics };
      setCameraDevices(cams);
      setMicDevices(mics);
    } catch {
      // the lists just stay as they were
    }
  }, []);

  // A webcam plugged in or out changes the lists.
  useEffect(() => {
    void refreshDevices();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const onChange = () => void refreshDevices();
    md.addEventListener('devicechange', onChange);
    return () => md.removeEventListener('devicechange', onChange);
  }, [refreshDevices]);

  const labelOf = (list: DeviceOption[], id: string | null) => list.find((d) => d.id === id)?.label ?? null;

  /** Notes which device a fresh track really came from (the browser knows even when the request was only "back" or "default"). */
  function rememberCameraTrack(track: MediaStreamTrack, hint: { exactId?: string | null; facing?: Facing | null }) {
    const settings = track.getSettings?.() ?? {};
    const id = settings.deviceId || hint.exactId || null;
    cameraIdRef.current = id;
    setCameraId(id);
    const f = settings.facingMode;
    cameraFacingRef.current = f === 'user' || f === 'environment' ? f : (hint.facing ?? guessFacing(track.label || '') ?? cameraFacingRef.current);
  }

  function rememberMicTrack(track: MediaStreamTrack, hint: string | null) {
    const id = track.getSettings?.().deviceId || hint || null;
    micIdRef.current = id;
    setMicId(id);
  }

  /** A device unplugged (or taken by another app) while the studio is open: fall back to the default and say so; never end the stream. */
  function watchLocalTrack(track: MediaStreamTrack, kind: 'camera' | 'microphone') {
    track.onended = () => {
      const p = participantsRef.current.get('local');
      if (!p || (kind === 'camera' ? p.videoTrack : p.audioTrack) !== track || switchingRef.current) return;
      void (kind === 'camera'
        ? swapCameraTrack({}, 'The camera was disconnected, so the studio switched to the default camera.')
        : swapMicTrack(null, 'The microphone was disconnected, so the studio switched to the default microphone.'));
    };
  }

  const startCamera = useCallback(async () => {
    setCameraStarting(true);
    try {
      // A vertical stream asks for a tall picture (a phone gives one; a webcam gives the closest mode it has,
      // so less of the frame is cropped away). `ideal` never fails the request. The remembered camera and
      // microphone are asked for as `ideal` too, so one that has gone away just means the default.
      await refreshDevices(); // so a remembered camera that has since gone is recognised and skipped
      const saved = loadDeviceChoice();
      const camPick = resolveRemembered(saved.cameraId, devicesRef.current.cams);
      const micPick = resolveRemembered(saved.micId, devicesRef.current.mics);
      const video = buildVideoConstraints({ portrait: orientationRef.current === 'portrait', idealId: camPick });
      const audio = buildAudioConstraints(AUDIO_CONSTRAINTS, { idealId: micPick });
      const localStream = await navigator.mediaDevices.getUserMedia({ video, audio });
      const videoEl = document.createElement('video');
      videoEl.srcObject = localStream;
      videoEl.muted = true;
      videoEl.autoplay = true;
      videoEl.playsInline = true;
      await videoEl.play();

      const videoTrack = localStream.getVideoTracks()[0];
      const audioTrack = localStream.getAudioTracks()[0];
      participantsRef.current.set('local', {
        id: 'local',
        pc: null,
        videoEl,
        displayName: 'Host',
        videoTrack,
        audioTrack,
        audioEnabled: true,
        videoEnabled: true,
        joinedAt: performance.now(),
        onStage: true,
        chroma: { ...hostChromaRef.current.settings },
        chromaBg: hostChromaRef.current.bg,
        keyer: null,
        mask: null,
        maskAt: 0,
        segPreview: false,
      });
      connectAudioTrack('local', audioTrack);
      if (videoTrack) {
        rememberCameraTrack(videoTrack, { exactId: camPick });
        watchLocalTrack(videoTrack, 'camera');
      }
      if (audioTrack) {
        rememberMicTrack(audioTrack, micPick);
        watchLocalTrack(audioTrack, 'microphone');
      }
      void refreshDevices(); // labels exist now that the browser has asked permission
      renderParticipantList();
      setCameraStarted(true);

      // A guest may already be connected from before the host's camera
      // started (nothing in the UI requires camera-first) -- addHostTracksTo
      // on an already-stable connection queues a renegotiation (see
      // handleGuestOffer's onnegotiationneeded) so they still end up
      // receiving the host's video/audio, just one round-trip later.
      for (const p of participantsRef.current.values()) {
        if (p.pc) addHostTracksTo(p.pc);
      }
    } catch (err) {
      setStatus({ text: `Could not start camera: ${(err as Error).message}`, isError: true });
    } finally {
      setCameraStarting(false);
    }
  }, [refreshDevices]);

  /** Sends a new local track to every guest connection in place of the old one (no renegotiation, guests keep their view). */
  function replaceOnPeers(oldTrack: MediaStreamTrack | null, next: MediaStreamTrack) {
    if (!oldTrack) return;
    for (const g of participantsRef.current.values()) {
      const sender = g.pc?.getSenders().find((s) => s.track === oldTrack);
      if (sender) void sender.replaceTrack(next).catch((e) => console.warn('replaceTrack failed', e));
    }
  }

  /**
   * Swaps the host's camera while everything keeps running: the new picture is already playing in a fresh video
   * element before it replaces the old one, so the tile never goes black, and the guests' connections get
   * replaceTrack. The broadcast carries the canvas, which keeps drawing from `p.videoEl`, so it is untouched.
   * On failure the previous camera keeps running (or is re-opened where the browser allows only one camera).
   */
  async function swapCameraTrack(
    choice: { exactId?: string | null; facing?: Facing | null },
    note?: string,
    quietFail = false,
  ): Promise<{ ok: boolean; error?: unknown }> {
    const p = participantsRef.current.get('local');
    if (!p || switchingRef.current) return { ok: false };
    switchingRef.current = true;
    setSwitchingDevice(true);
    const portrait = orientationRef.current === 'portrait';
    const old = p.videoTrack;
    const prevId = cameraIdRef.current;
    const ask = (c: { exactId?: string | null; facing?: Facing | null }) =>
      navigator.mediaDevices.getUserMedia({ video: buildVideoConstraints({ portrait, ...c }) });
    const busy = (e: unknown) => ['NotReadableError', 'AbortError', 'TrackStartError'].includes((e as { name?: string })?.name ?? '');
    try {
      let ns: MediaStream | null = null;
      let failure: unknown = null;
      // Some phones (iOS Safari, many Androids) allow one open camera: release the old one first there.
      if (isIOS() && old) old.stop();
      try {
        ns = await ask(choice);
      } catch (e) {
        failure = e;
        if (busy(e) && old && old.readyState === 'live') {
          old.stop();
          try {
            ns = await ask(choice);
            failure = null;
          } catch (e2) {
            failure = e2;
          }
        }
      }
      if (!ns) {
        // If the old camera was already released, open it (or the default) again so the picture does not stay frozen.
        if (old && old.readyState === 'ended') {
          let back: MediaStream | null = null;
          try {
            back = await ask({ exactId: prevId });
          } catch {
            back = await ask({}).catch(() => null);
          }
          if (back) await installVideo(back, {});
        }
        if (!quietFail) setStatus({ text: `Could not switch camera: ${describeMediaError(failure)} The previous camera stays on.`, isError: true });
        return { ok: false, error: failure };
      }
      await installVideo(ns, choice);
      // Only a choice the host made is remembered (not the automatic fallback after an unplug, which passes a note).
      if (!note && cameraIdRef.current) saveDeviceChoice({ cameraId: cameraIdRef.current });
      const label = labelOf(devicesRef.current.cams, cameraIdRef.current);
      setStatus({ text: note ?? (label ? `Camera: ${label}` : 'Camera switched.'), isError: false });
      void refreshDevices();
      return { ok: true };
    } finally {
      switchingRef.current = false;
      setSwitchingDevice(false);
    }
  }

  async function installVideo(ns: MediaStream, hint: { exactId?: string | null; facing?: Facing | null }) {
    const p = participantsRef.current.get('local');
    const track = ns.getVideoTracks()[0];
    if (!p || !track) {
      ns.getTracks().forEach((t) => t.stop());
      return;
    }
    const el = document.createElement('video');
    el.srcObject = new MediaStream([track, ...(p.audioTrack ? [p.audioTrack] : [])]);
    el.muted = true;
    el.autoplay = true;
    el.playsInline = true;
    await el.play().catch(() => {});
    if (el.readyState < 2) {
      await new Promise<void>((res) => {
        el.onloadeddata = () => res();
        setTimeout(res, 1500);
      });
    }
    track.enabled = p.videoEnabled;
    const oldTrack = p.videoTrack;
    const oldEl = p.videoEl;
    p.videoEl = el;
    p.videoTrack = track;
    replaceOnPeers(oldTrack, track);
    if (oldTrack) {
      oldTrack.onended = null;
      oldTrack.stop();
    }
    oldEl.srcObject = null;
    rememberCameraTrack(track, hint);
    watchLocalTrack(track, 'camera');
    renderParticipantList();
  }

  /** Swaps the host's microphone: the mix's local source node is replaced; guests get replaceTrack. */
  async function swapMicTrack(exactId: string | null, note?: string): Promise<boolean> {
    const p = participantsRef.current.get('local');
    if (!p || switchingRef.current) return false;
    switchingRef.current = true;
    setSwitchingDevice(true);
    const old = p.audioTrack;
    const ask = (id: string | null) => navigator.mediaDevices.getUserMedia({ audio: buildAudioConstraints(AUDIO_CONSTRAINTS, { exactId: id }) });
    try {
      let ns: MediaStream;
      try {
        ns = await ask(exactId);
      } catch (e) {
        const name = (e as { name?: string })?.name ?? '';
        if (!(old && old.readyState === 'live' && (name === 'NotReadableError' || name === 'AbortError'))) throw e;
        old.stop();
        try {
          ns = await ask(exactId);
        } catch (e2) {
          const back = await ask(micIdRef.current).catch(() => null);
          if (back) await installAudio(back, micIdRef.current);
          throw e2;
        }
      }
      await installAudio(ns, exactId);
      if (!note && micIdRef.current) saveDeviceChoice({ micId: micIdRef.current });
      const label = labelOf(devicesRef.current.mics, micIdRef.current);
      setStatus({ text: note ?? (label ? `Microphone: ${label}` : 'Microphone switched.'), isError: false });
      void refreshDevices();
      return true;
    } catch (err) {
      setStatus({ text: `Could not switch microphone: ${describeMediaError(err, 'microphone')} The previous microphone stays on.`, isError: true });
      return false;
    } finally {
      switchingRef.current = false;
      setSwitchingDevice(false);
    }
  }

  async function installAudio(ns: MediaStream, hint: string | null = null) {
    const p = participantsRef.current.get('local');
    const track = ns.getAudioTracks()[0];
    if (!p || !track) {
      ns.getTracks().forEach((t) => t.stop());
      return;
    }
    track.enabled = p.audioEnabled;
    const oldTrack = p.audioTrack;
    p.audioTrack = track;
    // Replace the local source node in the mix (a host moved backstage stays out of the broadcast mix).
    removeParticipantAudio('local');
    connectAudioTrack('local', track);
    if (!p.onStage) {
      try {
        audioSourceNodesRef.current.get('local')?.disconnect(audioDestinationRef.current!);
      } catch {
        // already apart
      }
    }
    replaceOnPeers(oldTrack, track);
    if (oldTrack) {
      oldTrack.onended = null;
      oldTrack.stop();
    }
    rememberMicTrack(track, hint);
    watchLocalTrack(track, 'microphone');
    renderParticipantList();
  }

  /** Picks a camera. Before the camera is on this starts it with that choice. */
  const selectCamera = useCallback(
    async (id: string) => {
      if (!id) return;
      if (!participantsRef.current.has('local')) {
        saveDeviceChoice({ cameraId: id });
        cameraIdRef.current = id;
        setCameraId(id);
        await startCamera();
        return;
      }
      if (id === cameraIdRef.current) return;
      await swapCameraTrack({ exactId: id });
    },
    [startCamera],
  );

  const selectMic = useCallback(async (id: string) => {
    if (!id) return;
    if (!participantsRef.current.has('local')) {
      saveDeviceChoice({ micId: id });
      micIdRef.current = id;
      setMicId(id);
      return;
    }
    if (id === micIdRef.current) return;
    await swapMicTrack(id);
  }, []);

  /** Front <-> back. Names that tell the cameras apart pick a device; otherwise the browser is asked for the other facing, and failing that the next camera. */
  const flipCamera = useCallback(async () => {
    if (!participantsRef.current.has('local') || switchingRef.current) return;
    const cams = devicesRef.current.cams;
    const target = pickFlipTarget(cams, cameraIdRef.current, cameraFacingRef.current);
    if (target) {
      await swapCameraTrack({ exactId: target.id, facing: target.facing });
      return;
    }
    const first = await swapCameraTrack({ facing: otherFacing(cameraFacingRef.current) }, undefined, true);
    if (first.ok) return;
    const next = nextCamera(cams, cameraIdRef.current);
    if (next) {
      const second = await swapCameraTrack({ exactId: next.id }, undefined, true);
      if (second.ok) return;
    }
    setStatus({ text: `Could not flip the camera: ${describeMediaError(first.error)} The previous camera stays on.`, isError: true });
  }, []);

  // setLayout is the shared primitive -- it sets the layout directly (used
  // by both the toggle button and scene-switching) and persists it to the
  // backend exactly like the original toggle-only implementation did.
  const setLayout = useCallback((next: LayoutMode) => {
    beginTransition();
    layoutModeRef.current = next;
    setLayoutMode(next);
    setStatus({ text: `Layout: ${LAYOUT_BY_ID[next]?.name ?? next}`, isError: false });

    if (stream?.studioSessionId) {
      updateLayout(stream.studioSessionId, { layout: next, overlays: [] }).catch((err) => {
        console.warn('Failed to persist layout change', err);
      });
    }
  }, [stream]);

  const toggleLayout = useCallback(() => {
    setLayout(layoutModeRef.current === 'grid' ? 'spotlight' : 'grid');
  }, [setLayout]);

  // ---- Screen sharing (host-only) ---------------------------------------
  //
  // Added to participantsRef.current under the synthetic SCREEN_SHARE_ID
  // key, following the exact same shape as every real participant entry --
  // that's what lets it ride the existing grid/spotlight draw loop (and
  // the broadcast audio mix) with zero extra plumbing. It's composited
  // into the canvas the host publishes, same as any guest, but -- unlike
  // a guest's camera -- never reaches another participant's own meeting
  // grid (see useGuestStudio): that's a direct mesh between real
  // participants' RTCPeerConnections, with no path for the host to also
  // fan a synthetic, non-participant track into it.

  const stopScreenShare = useCallback(() => {
    const p = participantsRef.current.get(SCREEN_SHARE_ID);
    if (!p) return;
    p.videoTrack?.stop();
    p.audioTrack?.stop();
    participantsRef.current.delete(SCREEN_SHARE_ID);
    removeParticipantAudio(SCREEN_SHARE_ID);
    renderParticipantList();
    setScreenSharing(false);
  }, []);

  const startScreenShare = useCallback(async () => {
    try {
      let displayStream: MediaStream;
      try {
        displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      } catch {
        // Some browsers/permission states reject audio:true for display
        // capture -- retry video-only rather than failing the whole feature.
        displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      }

      const videoEl = document.createElement('video'); // never mounted -- pure canvas.drawImage source, same as every other participant
      videoEl.srcObject = displayStream;
      videoEl.muted = true;
      videoEl.autoplay = true;
      videoEl.playsInline = true;
      await videoEl.play();

      const videoTrack = displayStream.getVideoTracks()[0];
      const audioTrack = displayStream.getAudioTracks()[0] ?? null;

      participantsRef.current.set(SCREEN_SHARE_ID, {
        id: SCREEN_SHARE_ID,
        pc: null,
        videoEl,
        displayName: 'Screen share',
        videoTrack,
        audioTrack,
        audioEnabled: true,
        videoEnabled: true,
        joinedAt: performance.now(),
        onStage: true,
        chroma: { ...DEFAULT_CHROMA },
        chromaBg: null,
        keyer: null,
        mask: null,
        maskAt: 0,
        segPreview: false,
      });

      if (audioTrack) connectAudioTrack(SCREEN_SHARE_ID, audioTrack);

      // Fires when the browser's own native "Stop sharing" control is used
      // (not just our button) -- run the exact same cleanup either way.
      videoTrack.onended = () => stopScreenShare();

      renderParticipantList();
      setScreenSharing(true);
    } catch (err) {
      setStatus({ text: `Could not start screen share: ${(err as Error).message}`, isError: true });
    }
  }, [stopScreenShare]);

  /** Creates a guest invite, copies it, and remembers it for the share buttons. Resolves with the link (null on failure). */
  const createInviteLink = useCallback(async (password?: string): Promise<string | null> => {
    if (!stream?.studioSessionId) return null;
    try {
      const { joinUrl } = await createInvite(stream.studioSessionId, { password });
      setLastInvite({ url: joinUrl, passwordProtected: !!password });
      const suffix = password ? ' (password required)' : '';
      try {
        await navigator.clipboard.writeText(joinUrl);
        setInviteMessage({ text: `Guest link${suffix}, copied to clipboard: ${joinUrl}`, isError: false });
      } catch {
        setInviteMessage({ text: `Guest link${suffix}: ${joinUrl}`, isError: false });
      }
      return joinUrl;
    } catch (err) {
      setInviteMessage({ text: err instanceof ApiError ? err.message : 'Failed to create invite.', isError: true });
      return null;
    }
  }, [stream]);

  function toggleParticipantAudio(id: string) {
    const p = participantsRef.current.get(id);
    if (!p) return;
    p.audioEnabled = !p.audioEnabled;
    if (p.audioTrack) p.audioTrack.enabled = p.audioEnabled;
    renderParticipantList();
  }

  function toggleParticipantVideo(id: string) {
    const p = participantsRef.current.get(id);
    if (!p) return;
    p.videoEnabled = !p.videoEnabled;
    if (p.videoTrack) p.videoTrack.enabled = p.videoEnabled;
    renderParticipantList();
  }

  function togglePin(id: string) {
    pinnedIdRef.current = pinnedIdRef.current === id ? null : id;
    setPinnedId(pinnedIdRef.current);
    renderParticipantList();
  }

  /** Backstage: excluded from the composited canvas (see the entries filter
   * in the draw loop) and, here, disconnected from the broadcast's audio
   * mix specifically -- `audioSourceNodesRef`'s node fans out to several
   * destinations (the full mix, every other guest's mix-minus, the host's
   * own speakers), and `AudioNode.disconnect(destinationNode)` targets only
   * one of those, so a backstage guest stays audible to the room (and to
   * the host) without reaching the audience. */
  function toggleOnStage(id: string) {
    const p = participantsRef.current.get(id);
    if (!p) return;
    p.onStage = !p.onStage;
    const source = audioSourceNodesRef.current.get(id);
    if (source && audioDestinationRef.current) {
      if (p.onStage) {
        source.connect(audioDestinationRef.current);
      } else {
        try {
          source.disconnect(audioDestinationRef.current);
        } catch {
          // Already disconnected (e.g. toggled before any audio track ever
          // arrived for this participant) -- nothing further to do.
        }
      }
    }
    renderParticipantList();
  }

  const dropParticipant = useCallback((id: string) => {
    if (id === 'local' || id === SCREEN_SHARE_ID) return; // not a real guest -- use stopScreenShare instead
    const p = participantsRef.current.get(id);
    if (!p) return;
    socketRef.current?.emit('signal', { to: id, type: 'kicked', payload: {} });
    p.pc?.close();
    p.keyer?.dispose();
    participantsRef.current.delete(id);
    renderParticipantList();
    removeParticipantAudio(id);
  }, []);

  /** Decodes a GIF logo's frames in the background; until then (or if that is impossible) the static first frame shows. */
  function startLogoAnimation(blob: Blob) {
    const token = ++logoAnimTokenRef.current;
    logoAnimRef.current = null;
    setLogoStill(null);
    void loadAnimatedLogo(blob, Math.max(256, brandingRef.current.logoSize * 2)).then(({ image, reason }) => {
      if (token !== logoAnimTokenRef.current) return;
      if (image) logoAnimRef.current = { anim: image, startedAt: performance.now() };
      else setLogoStill(reason ?? null);
    });
  }

  function setLogoFile(file: File | null) {
    if (!file) return;
    startLogoAnimation(file);
    const img = new Image();
    img.onload = () => {
      brandingRef.current.logoImg = img;
      logoAppearedAtRef.current = performance.now();
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(file);

    // Also keep it (as a data URL) so a reload doesn't lose the logo.
    if (stream && file.size <= 1_000_000) {
      const reader = new FileReader();
      reader.onload = () => savePersisted(stream.id, { logoDataUrl: String(reader.result) });
      reader.readAsDataURL(file);
    }
  }

  function clearLogo() {
    logoAnimTokenRef.current += 1;
    logoAnimRef.current = null;
    setLogoStill(null);
    brandingRef.current.logoImg = null;
    if (streamIdRef.current) savePersisted(streamIdRef.current, { logoDataUrl: null });
  }

  async function fetchAssetFile(assetId: string, fallbackName: string): Promise<File> {
    const res = await fetch(assetFileUrl(assetId), { credentials: 'include' });
    if (!res.ok) throw new Error(`asset ${res.status}`);
    const blob = await res.blob();
    return new File([blob], fallbackName, { type: blob.type || 'image/png' });
  }

  /** Applies a saved brand kit (logo, wallpaper, logo position/size, lower-third look) to this stream; null = go back to manual. */
  async function applyBrandKit(kit: BrandKit | null, opts: { silent?: boolean } = {}) {
    setActiveKitId(kit ? kit.id : null);
    if (streamIdRef.current) savePersisted(streamIdRef.current, { brandKitId: kit ? kit.id : null, kitPending: !!kit && !opts.silent });
    if (!kit) {
      // "Manual": the look stays as it is, but ads that came from a kit leave the canvas (ads picked on this computer stay).
      clearKitAds();
      return;
    }
    const set = kitSetFor(kit, orientationRef.current);
    setLogoPosition(kit.logoPosition);
    setLogoSize(kit.logoSize);
    setLowerThird({ style: kit.lowerThirdStyle });
    // A reload (silent) keeps the clock the host set for this stream; only an explicit pick (or a first apply) takes the kit's.
    if (!opts.silent) applyKitClock(kit);
    if (!opts.silent) setAdsShrink(kit.adsShrinkPicture !== false);
    // The logo, the wallpaper and each ad load on their own: one missing file never stops the others.
    const failed: string[] = [];
    const guard = async (what: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch {
        failed.push(what);
      }
    };
    await Promise.all([
      guard('logo', async () => {
        if (set.logoAssetId) setLogoFile(await fetchAssetFile(set.logoAssetId, `${kit.name} logo`));
        else clearLogo();
      }),
      guard('wallpaper', async () => {
        if (set.wallpaperAssetId) {
          await setWallpaperFile(await fetchAssetFile(set.wallpaperAssetId, `${kit.name} wallpaper`));
          setWallpaperDim(kit.wallpaperDim);
        } else if (wallpaperRef.current) {
          clearWallpaper();
        }
      }),
      // A reload (silent) keeps the per-stream ad overrides the host made; only an explicit pick applies the kit's ads.
      ...(opts.silent ? [] : AD_PLACEMENTS.map((p) => guard(`${AD_PLACEMENT_LABEL[p]} ad`, () => applyKitAd(kit, p)))),
    ]);
    if (!opts.silent) {
      refreshAds();
      persistAds();
    }
    if (failed.length > 0) {
      // kitPending stays set, so the next open of this stream tries the kit again.
      console.warn('[brand kit] could not load', failed.join(', '), 'of kit', kit.name);
      setStatus({ text: `Could not load the ${failed.join(', ')} of brand kit "${kit.name}". Check your connection and pick the kit again.`, isError: true });
    } else if (!opts.silent) {
      if (streamIdRef.current) savePersisted(streamIdRef.current, { kitPending: false });
      const timed = set.ads.some((a) => a.mode === 'interval');
      const layer = adLayerRef.current!;
      const offWarning = adsOffStatus(offAdPlacements({ lower_third: layer.info('lower_third'), side_third: layer.info('side_third'), full_screen: layer.info('full_screen'), l_shape: layer.info('l_shape') }));
      setStatus({
        text: `Applied brand kit "${kit.name}".${timed ? ' Ads set to "now and then" show on their timer; it starts again when you go live (see the Ads tab).' : ''}${offWarning ? ` ${offWarning}` : ''}`,
        isError: false,
        warn: !!offWarning,
      });
    }
  }

  // ---- Clock (on-air date and time) -------------------------------------------

  function storeClock(next: ClockSettings, kitId: string | null) {
    clockRef.current = next;
    setClockState(next);
    setClockKitId(kitId);
    if (streamIdRef.current) savePersisted(streamIdRef.current, { clock: next, clockKitId: kitId });
  }

  /** Takes the kit's clock settings for this stream (they stay marked "from the kit" until the host changes one). */
  function applyKitClock(kit: BrandKit) {
    storeClock(clockFromKit(kit), kit.id);
  }

  /** The host's own change for this stream: wins over the kit from now on, also after a reload. */
  function setClock(patch: Partial<ClockSettings>) {
    storeClock(normalizeClock({ ...clockRef.current, ...patch }), null);
  }

  // ---- Ads ---------------------------------------------------------------

  function refreshAds() {
    const layer = adLayerRef.current!;
    setAdsUi({ lower_third: layer.info('lower_third'), side_third: layer.info('side_third'), full_screen: layer.info('full_screen'), l_shape: layer.info('l_shape') });
  }

  /** What one ad keeps for this stream (on/off, where the file came from, its time). */
  function persistedOf(i: AdInfo): PersistedAd {
    return { source: i.source!, assetId: i.assetId, name: i.name ?? '', enabled: i.enabled, schedule: i.schedule, showSec: i.showSec };
  }

  /**
   * Keeps what the host chose per stream: the FIRST ad of each placement under `ads` (the format from before sequences, still readable)
   * and the rest of the sequence under `adsMore`. Manual Show/Hide is never kept; the rotation position follows from the clock.
   */
  function persistAds() {
    const id = streamIdRef.current;
    if (!id) return;
    const layer = adLayerRef.current!;
    const ads: Partial<Record<AdPlacement, PersistedAd>> = {};
    const adsMore: Partial<Record<AdPlacement, PersistedAd[]>> = {};
    for (const p of AD_PLACEMENTS) {
      const i = layer.info(p);
      const kept = [i, ...i.more].filter((a) => a.hasMedia && a.source);
      if (kept.length > 0) ads[p] = persistedOf(kept[0]);
      if (kept.length > 1) adsMore[p] = kept.slice(1).map(persistedOf);
    }
    savePersisted(id, { ads, adsMore });
    void syncAdFiles();
  }

  /** Keeps the small pictures picked on this computer in this browser, under the key of their place in the sequence (writes the latest state only). */
  const adFilesSeqRef = useRef(0);
  async function syncAdFiles() {
    const id = streamIdRef.current;
    if (!id) return;
    const mine = ++adFilesSeqRef.current;
    const layer = adLayerRef.current!;
    const rec: Record<string, string> = {};
    for (const p of AD_PLACEMENTS) {
      for (let i = 0; i < layer.count(p); i++) {
        const blob = layer.mediaBlob(p, i);
        if (!blob || layer.adInfo(p, i).source !== 'computer' || blob.size > 1_000_000) continue;
        try {
          rec[adFileKey(p, i)] = await blobToDataUrl(blob);
        } catch {
          // this picture just does not survive a reload
        }
      }
    }
    if (mine !== adFilesSeqRef.current) return; // a newer change wrote its own state
    saveAdFiles(id, rec);
  }

  /** "Shrink picture while ads show": per stream, starts from the kit's choice (default on). */
  function setAdsShrink(on: boolean) {
    adLayerRef.current!.setShrink(on);
    setAdsShrinkState(on);
    if (streamIdRef.current) savePersisted(streamIdRef.current, { adsShrink: on });
  }

  /** `index` = one ad of the placement's sequence; omitted = every ad of it (the placement's On switch, a remote-support command). */
  function setAdEnabled(p: AdPlacement, enabled: boolean, index?: number) {
    adLayerRef.current!.setEnabled(p, enabled, index);
    refreshAds();
    persistAds();
  }

  function setAdSchedule(p: AdPlacement, schedule: AdSchedule) {
    if (scheduleError(schedule)) return;
    adLayerRef.current!.setSchedule(p, schedule);
    refreshAds();
    persistAds();
  }

  /** One ad's own time: seconds it is shown for ("now and then") or before the next ad ("always on"). Out-of-range values are ignored. */
  function setAdShowSec(p: AdPlacement, index: number, sec: number) {
    const layer = adLayerRef.current!;
    const range = layer.info(p).schedule.mode === 'interval' ? AD_SHOW_SEC_RANGE : AD_DWELL_RANGE;
    if (!Number.isInteger(sec) || sec < range.min || sec > range.max) return;
    layer.setShowSec(p, index, sec);
    refreshAds();
    persistAds();
  }

  /** Where an ad's "now and then" schedule is (for the card's countdown). */
  function adTiming(p: AdPlacement) {
    return adLayerRef.current!.timing(p);
  }

  /** The ad of the placement showing now (or showing next, while a "now and then" sequence is hidden): its index in the sequence. */
  function adCurrent(p: AdPlacement): number | null {
    return adLayerRef.current!.info(p).current;
  }

  function setAdManual(p: AdPlacement, manual: AdManual) {
    adLayerRef.current!.setManual(p, manual);
    refreshAds();
  }

  /** Moves an ad one place up or down in its placement's sequence. */
  function moveAd(p: AdPlacement, from: number, to: number) {
    adLayerRef.current!.moveAd(p, from, to);
    refreshAds();
    persistAds();
  }

  /** Takes one ad out of its sequence (the next ones move up). */
  function removeAd(p: AdPlacement, index: number) {
    adLayerRef.current!.removeAd(p, index);
    refreshAds();
    persistAds();
  }

  /**
   * Replaces the picture of one ad with a file from this computer (kept in memory; small ones also in this browser, never uploaded).
   * `index` = its place in the placement's sequence (0 = the first ad; the count of the sequence appends one more, up to 5).
   * file = null removes that ad.
   */
  async function setAdFile(p: AdPlacement, file: File | null, index = 0) {
    const layer = adLayerRef.current!;
    if (!file) {
      removeAd(p, index);
      return;
    }
    if (index >= MAX_ADS_PER_PLACEMENT) {
      setStatus({ text: `A place can play at most ${MAX_ADS_PER_PLACEMENT} ads in turn.`, isError: true });
      return;
    }
    if (!AD_FILE_TYPES.includes(file.type)) {
      setStatus({ text: 'Choose a PNG, JPG, WebP or GIF picture for the ad.', isError: true });
      return;
    }
    if (file.size > MAX_AD_FILE_BYTES) {
      setStatus({ text: `That picture is too large for an ad -- the limit is ${MAX_AD_FILE_BYTES / 1024 / 1024} MB.`, isError: true });
      return;
    }
    const ok = await layer.setMedia(p, file, { source: 'computer', name: file.name }, MAX_AD_SIDE, index);
    if (ok === 'too-big') {
      setStatus({ text: `That picture is too big for an ad -- its longest side must be at most ${MAX_AD_SIDE}px.`, isError: true });
      if (index > 0 && !layer.adInfo(p, index).hasMedia) layer.removeAd(p, index); // do not leave an empty slot behind
      refreshAds();
      return;
    }
    if (ok !== true) {
      setStatus({ text: 'That picture could not be opened. Try a different file.', isError: true });
      if (index > 0 && !layer.adInfo(p, index).hasMedia) layer.removeAd(p, index);
      refreshAds();
      return;
    }
    refreshAds();
    persistAds();
  }

  async function loadKitAd(p: AdPlacement, ad: BrandKit['ads'][number], kitName: string, index = 0): Promise<void> {
    const layer = adLayerRef.current!;
    const file = await fetchAssetFile(ad.assetId, `${kitName} ${p}${index > 0 ? ` ${index + 1}` : ''}`);
    const ok = await layer.setMedia(p, file, { source: 'kit', assetId: ad.assetId, name: file.name }, undefined, index);
    if (ok !== true) throw new Error('ad picture');
    // A kit ad always starts ON in the studio: the kit's own On flag is a stored preference for the kit editor only (a stream's
    // saved choice still wins after a reload, see restoreAds). Hosts who switch an ad off here get the switched-off warnings.
    layer.setEnabled(p, true, index);
    if (index === 0) {
      // The placement plays by its first ad's mode and pause between showings.
      layer.setSchedule(p, ad.mode === 'interval' && ad.showSec && ad.everySec ? { mode: 'interval', showSec: ad.showSec, everySec: ad.everySec } : { mode: 'continuous' });
      layer.setManual(p, null);
    }
    if (ad.showSec && !(index === 0 && ad.mode === 'interval')) layer.setShowSec(p, index, ad.showSec);
    else if (index === 0 && ad.mode !== 'interval') layer.setShowSec(p, 0, AD_DWELL_DEFAULT);
  }

  /** One place of the kit's ads: the kit's sequence fills the card; with none, kit ads already there go (files picked on this computer stay). */
  async function applyKitAd(kit: BrandKit, p: AdPlacement) {
    const layer = adLayerRef.current!;
    const seq = kitAdSequence(kit, orientationRef.current, p);
    if (seq.length === 0) {
      layer.removeBySource(p, 'kit');
      return;
    }
    layer.ensureSlots(p, seq.length); // slots first, so the ads keep their order while they load in parallel
    await Promise.all(seq.map((ad, i) => loadKitAd(p, ad, kit.name, i)));
    layer.trimTo(p, seq.length);
  }

  /** "Manual (no kit)": ads that came from a kit are taken off the canvas; ads the host picked from the computer stay. */
  function clearKitAds() {
    const layer = adLayerRef.current!;
    for (const p of AD_PLACEMENTS) layer.removeBySource(p, 'kit');
    refreshAds();
    persistAds();
  }

  /** Goes back to the active brand kit's ads for this place (after a file was picked from the computer). */
  async function useKitAd(p: AdPlacement) {
    const kit = brandKits.find((k) => k.id === activeKitId);
    if (!kit || kitAdSequence(kit, orientationRef.current, p).length === 0) return;
    try {
      await applyKitAd(kit, p);
      refreshAds();
      persistAds();
    } catch {
      setStatus({ text: 'Could not load the ad from the brand kit. Check your connection and try again.', isError: true });
    }
  }

  /** Reload: put the per-stream ad overrides back (pictures from this browser or the library). `savedMore` = the rest of each sequence (absent in state saved before sequences). */
  function restoreAds(streamId: string, saved: Partial<Record<AdPlacement, PersistedAd>> | undefined, savedMore?: Partial<Record<AdPlacement, PersistedAd[]>>) {
    if (!saved) return;
    const layer = adLayerRef.current!;
    const files = loadAdFiles(streamId);
    const note = { saved, pending: 0 };
    const settle = () => {
      note.pending -= 1;
      if (note.pending === 0) for (const q of AD_PLACEMENTS) layer.compact(q); // a picture that could not be restored leaves no empty slot in a sequence
      refreshAds(); // also wakes the effect that shows the switched-off note once every picture has loaded (or failed)
    };
    restoredAdsRef.current = note;
    for (const p of AD_PLACEMENTS) {
      const first = saved[p];
      const rest = Array.isArray(savedMore?.[p]) ? savedMore![p]!.slice(0, MAX_ADS_PER_PLACEMENT - 1) : [];
      const list = [first, ...rest].filter((a): a is PersistedAd => !!a && typeof a === 'object');
      if (list.length === 0) continue;
      layer.ensureSlots(p, list.length);
      list.forEach((a, i) => {
        // What the browser kept may be old or hand-edited: a bad schedule falls back to "always on", never breaks the draw loop.
        const sched: AdSchedule =
          a.schedule && (a.schedule.mode === 'continuous' || (a.schedule.mode === 'interval' && !scheduleError(a.schedule))) ? a.schedule : { mode: 'continuous' };
        const apply = (ok: unknown) => {
          if (ok !== true) return;
          layer.setEnabled(p, a.enabled !== false, i);
          if (i === 0) layer.setSchedule(p, sched);
          if (typeof a.showSec === 'number' && Number.isInteger(a.showSec) && a.showSec > 0 && !(i === 0 && sched.mode === 'interval')) layer.setShowSec(p, i, a.showSec);
          refreshAds();
        };
        if (a.source === 'kit' && a.assetId) {
          note.pending += 1;
          void fetchAssetFile(a.assetId, a.name)
            .then((f) => layer.setMedia(p, f, { source: 'kit', assetId: a.assetId, name: a.name }, undefined, i))
            .then(apply)
            .catch(() => undefined)
            .finally(settle);
        } else if (a.source === 'computer' && files[adFileKey(p, i)]) {
          note.pending += 1;
          void fetch(files[adFileKey(p, i)]!)
            .then((r) => r.blob())
            .then((b) => layer.setMedia(p, b, { source: 'computer', name: a.name }, MAX_AD_SIDE, i))
            .then(apply)
            .catch(() => undefined)
            .finally(settle);
        }
      });
    }
    if (note.pending === 0) restoredAdsRef.current = null;
  }

  // After a reload restored the ads: say which are switched off, and where the stream's remembered On/Off differs from the kit.
  useEffect(() => {
    const r = restoredAdsRef.current;
    if (!r || r.pending > 0 || !brandKitsLoaded || !stream || adsPlan === 'free') return;
    restoredAdsRef.current = null;
    const off = adsOffStatus(offAdPlacements(adsUi));
    const kitId = loadPersisted(stream.id).brandKitId;
    const kit = typeof kitId === 'string' ? brandKits.find((k) => k.id === kitId) : undefined;
    const diff = kit ? adOverrideNote(adOverrideDiffs(r.saved, kitSetFor(kit, stream.orientation ?? 'landscape').ads.map((x) => ({ placement: x.placement, enabled: true })))) : null;
    const text = [off, diff].filter(Boolean).join(' ');
    if (text) setStatus((cur) => (cur?.isError ? cur : { text, isError: false, warn: true }));
  }, [adsUi, brandKitsLoaded, brandKits, stream, adsPlan]);

  useEffect(() => {
    const layer = adLayerRef.current;
    if (layer) layer.onChange = refreshAds; // a GIF that falls back to a still picture shows a hint in its card
    return () => layer?.dispose();
  }, []);

  function setLogoSize(size: number) {
    if (Number.isFinite(size) && size > 0) {
      size = Math.min(BRANDING_RANGES.logoSize.max, size);
      brandingRef.current.logoSize = size;
      setBranding((b) => ({ ...b, logoSize: size }));
    }
  }

  function setLogoPosition(position: LogoPosition) {
    if (position !== 'left' && position !== 'right') return;
    brandingRef.current.logoPosition = position;
    setBranding((b) => ({ ...b, logoPosition: position }));
  }

  function setNewsText(text: string) {
    const trimmed = text.trim();
    if (!brandingRef.current.newsText && trimmed) {
      tickerAppearedAtRef.current = performance.now();
    }
    brandingRef.current.newsText = trimmed;
    newsScrollXRef.current = null;
    setBranding((b) => ({ ...b, newsText: trimmed }));
  }

  /** The TV news debate headline: kept as typed (so spaces survive typing), shown trimmed; empty hides the bar. */
  function setHeadline(text: string) {
    const next = text.slice(0, HEADLINE_MAX_LENGTH);
    headlineRef.current = next;
    setHeadlineState(next);
    if (streamIdRef.current) savePersisted(streamIdRef.current, { headline: next });
  }

  function setLowerThird(patch: Partial<LowerThirdSettings>) {
    const next = normalizeLowerThird({ ...lowerThirdRef.current, ...patch });
    lowerThirdRef.current = next;
    setLowerThirdState(next);
    if (streamIdRef.current) savePersisted(streamIdRef.current, { lowerThird: next });
  }

  function clearLowerThirdTimer() {
    if (lowerThirdTimerRef.current) clearTimeout(lowerThirdTimerRef.current);
    lowerThirdTimerRef.current = null;
  }

  function hideLowerThird() {
    clearLowerThirdTimer();
    lowerThirdLiveRef.current = false;
    setLowerThirdLive(false);
  }

  /** Slides the banner in (replaying the entrance if it was already showing); auto-hides if the host chose a time. */
  function showLowerThird() {
    if (!canLowerThirdRef.current || !lowerThirdRef.current.title.trim()) return;
    clearLowerThirdTimer();
    if (lowerThirdLiveRef.current) lowerThirdProgressRef.current = 0;
    lowerThirdLiveRef.current = true;
    setLowerThirdLive(true);
    const sec = lowerThirdRef.current.autoHideSec;
    if (sec > 0) lowerThirdTimerRef.current = setTimeout(hideLowerThird, sec * 1000);
  }

  function saveLowerThirdPreset() {
    const { title, subtitle } = lowerThirdRef.current;
    if (!title.trim()) return;
    const next = normalizePresets([
      ...lowerThirdPresets.filter((p) => !(p.title === title && p.subtitle === subtitle)),
      { title, subtitle },
    ]);
    setLowerThirdPresets(next);
    if (streamIdRef.current) savePersisted(streamIdRef.current, { lowerThirdPresets: next });
  }

  function deleteLowerThirdPreset(index: number) {
    const next = lowerThirdPresets.filter((_, i) => i !== index);
    setLowerThirdPresets(next);
    if (streamIdRef.current) savePersisted(streamIdRef.current, { lowerThirdPresets: next });
  }

  /** Loads a saved text and shows it straight away. */
  function playLowerThirdPreset(index: number) {
    const preset = lowerThirdPresets[index];
    if (!preset) return;
    setLowerThird({ title: preset.title, subtitle: preset.subtitle });
    showLowerThird();
  }

  function setNameFontSize(size: number) {
    if (Number.isFinite(size) && size > 0) {
      size = Math.min(BRANDING_RANGES.nameFontSize.max, size);
      brandingRef.current.nameFontSize = size;
      setBranding((b) => ({ ...b, nameFontSize: size }));
    }
  }

  function setNewsFontSize(size: number) {
    if (Number.isFinite(size) && size > 0) {
      size = Math.min(BRANDING_RANGES.newsFontSize.max, size);
      brandingRef.current.newsFontSize = size;
      setBranding((b) => ({ ...b, newsFontSize: size }));
    }
  }

  // ---- Canvas style and slides ------------------------------------------

  // ---- Wallpaper -----------------------------------------------------------

  function persistWallpaper() {
    if (!stream) return true;
    const wp = wallpaperRef.current;
    if (!wp || !wallpaperDataUrlRef.current) return savePersistedWallpaper(stream.id, null);
    const ws = wallpaperSettingsRef.current;
    return savePersistedWallpaper(stream.id, {
      name: wp.name,
      width: wp.width,
      height: wp.height,
      dataUrl: wallpaperDataUrlRef.current,
      focusX: ws.x,
      focusY: ws.y,
      dim: ws.dim,
    });
  }

  // ---- Green screen (chroma key), per participant -------------------------

  function persistHostChroma(chroma: ChromaSettings) {
    hostChromaRef.current.settings = chroma;
    if (streamIdRef.current) savePersisted(streamIdRef.current, { chroma });
  }

  /** Turns a person's green screen on or off and adjusts it. Plan-gated (Pro and up). */
  function setChroma(id: string, patch: Partial<ChromaSettings>) {
    const p = participantsRef.current.get(id);
    if (!p || id === SCREEN_SHARE_ID) return;
    if (patch.enabled && !canChromaKeyRef.current) {
      setStatus({ text: 'Removing the background is on the Pro plan.', isError: true });
      return;
    }
    if (patch.enabled) {
      if (!p.keyer) p.keyer = new ChromaKeyer();
      if (!p.keyer.supported) {
        p.keyer.dispose();
        p.keyer = null;
        setStatus({ text: "Your browser can't do green screen (WebGL is switched off or unavailable).", isError: true });
        return;
      }
    }
    p.chroma = normalizeChroma({ ...p.chroma, ...patch });
    if (id === 'local') persistHostChroma(p.chroma);
    if (p.chroma.mode === 'person' && (p.chroma.enabled || p.segPreview)) void ensureSegmenter();
    renderParticipantList();
  }

  /** The settings panel for a person opened or closed: while open, keep a cut-out mask coming so it can preview the result. */
  function setChromaPreview(id: string, on: boolean) {
    const p = participantsRef.current.get(id);
    if (!p) return;
    p.segPreview = on;
    if (on && p.chroma.mode === 'person') void ensureSegmenter();
  }

  /** The latest cut-out mask for a person (for the panel's preview). */
  function getChromaMask(id: string): MaskBytes | null {
    return participantsRef.current.get(id)?.mask ?? null;
  }

  /** The picture shown behind a keyed person (their own, instead of the stream's wallpaper / canvas style). */
  async function setChromaBackground(id: string, file: File | null) {
    const p = participantsRef.current.get(id);
    if (!p || id === SCREEN_SHARE_ID) return;
    if (!file) {
      p.chromaBg = null;
      if (id === 'local') {
        hostChromaRef.current.bg = null;
        hostChromaRef.current.bgData = null;
        if (streamIdRef.current) saveChromaBg(streamIdRef.current, null);
      }
      renderParticipantList();
      return;
    }
    if (!file.type.startsWith('image/')) {
      setStatus({ text: 'The picture behind a person must be an image file (JPG, PNG, WebP...).', isError: true });
      return;
    }
    try {
      const bg = await loadWallpaper(file);
      p.chromaBg = bg;
      if (id === 'local') {
        hostChromaRef.current.bg = bg;
        const data: SavedChromaBg = { name: bg.name, width: bg.width, height: bg.height, dataUrl: wallpaperToDataUrl(bg) };
        hostChromaRef.current.bgData = data;
        if (streamIdRef.current && !saveChromaBg(streamIdRef.current, data)) {
          setStatus({ text: 'Picture added. It is too large to keep after a reload, so you will need to add it again then.', isError: false });
        }
      }
      renderParticipantList();
    } catch {
      setStatus({ text: `Could not read "${file.name}" as an image.`, isError: true });
    }
  }

  async function setWallpaperFile(file: File | null) {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setStatus({ text: 'A wallpaper must be an image file (JPG, PNG, WebP...).', isError: true });
      return;
    }
    try {
      const wp = await loadWallpaper(file);
      beginTransition();
      wallpaperRef.current = wp;
      wallpaperDataUrlRef.current = wallpaperToDataUrl(wp);
      wallpaperSettingsRef.current = { x: WALLPAPER_RANGES.focus.default, y: WALLPAPER_RANGES.focus.default, dim: wallpaperSettingsRef.current.dim };
      setWallpaperState({ name: wp.name, width: wp.width, height: wp.height });
      setWallpaperFocusState({ x: WALLPAPER_RANGES.focus.default, y: WALLPAPER_RANGES.focus.default });
      if (!persistWallpaper()) {
        setStatus({ text: 'Wallpaper added. It is too large to keep after a reload, so you will need to add it again then.', isError: false });
      }
    } catch {
      setStatus({ text: `Could not read "${file.name}" as an image.`, isError: true });
    }
  }

  function clearWallpaper() {
    beginTransition();
    wallpaperRef.current = null;
    wallpaperDataUrlRef.current = null;
    setWallpaperState(null);
    persistWallpaper();
  }

  function setWallpaperFocus(x: number, y: number) {
    const clamp = (v: number) => Math.min(WALLPAPER_RANGES.focus.max, Math.max(WALLPAPER_RANGES.focus.min, v));
    wallpaperSettingsRef.current = { ...wallpaperSettingsRef.current, x: clamp(x), y: clamp(y) };
    setWallpaperFocusState({ x: clamp(x), y: clamp(y) });
    persistWallpaper();
  }

  function setWallpaperDim(dim: number) {
    const v = Math.min(WALLPAPER_RANGES.dim.max, Math.max(WALLPAPER_RANGES.dim.min, dim));
    wallpaperSettingsRef.current = { ...wallpaperSettingsRef.current, dim: v };
    setWallpaperDimState(v);
    persistWallpaper();
  }

  const setTheme = useCallback((id: string) => {
    if (!(id in THEME_BY_ID)) return;
    beginTransition();
    themeIdRef.current = id;
    setThemeIdState(id);
  }, []);

  const gotoSlide = useCallback((index: number) => {
    const count = slidesRef.current.length;
    if (count === 0) return;
    const next = Math.min(count - 1, Math.max(0, index));
    if (next === slideIndexRef.current) return;
    beginTransition();
    slideIndexRef.current = next;
    setSlideIndex(next);
  }, []);

  const addSlides = useCallback(async (files: FileList | File[] | null) => {
    if (!files) return;
    const images = Array.from(files).filter((f) => f.type.startsWith('image/'));
    if (images.length === 0) {
      setStatus({ text: 'Slides must be image files (PNG, JPG, WebP...). Export a PDF or deck as images first.', isError: true });
      return;
    }
    if (slidesRef.current.length >= MAX_SLIDES) {
      setStatus({ text: `The slideshow already has ${MAX_SLIDES} slides, the limit. Clear some first.`, isError: true });
      return;
    }
    const loaded: SlideImage[] = [];
    for (const f of images) {
      try {
        loaded.push(await loadSlide(f));
      } catch {
        setStatus({ text: `Could not read "${f.name}" as an image.`, isError: true });
      }
    }
    if (loaded.length === 0) return;
    // Decoding is async, so the room is worked out here, after it: two overlapping adds can't exceed the cap.
    const room = Math.max(0, MAX_SLIDES - slidesRef.current.length);
    const kept = loaded.slice(0, room);
    slidesRef.current = [...slidesRef.current, ...kept];
    setSlides(slidesRef.current.map((x) => ({ name: x.name, thumb: slideThumb(x) })));
    if (kept.length < loaded.length || images.length > loaded.length) {
      setStatus({ text: `Added ${kept.length} of ${images.length} slides (limit ${MAX_SLIDES}, images only).`, isError: false });
    }
  }, []);

  const clearSlides = useCallback(() => {
    slidesRef.current = [];
    slideIndexRef.current = 0;
    setSlides([]);
    setSlideIndex(0);
  }, []);

  const nextSlide = useCallback(() => gotoSlide(slideIndexRef.current + 1), [gotoSlide]);
  const prevSlide = useCallback(() => gotoSlide(slideIndexRef.current - 1), [gotoSlide]);

  // Arrow keys flip slides (not while typing in a field).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (slidesRef.current.length === 0) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') nextSlide();
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') prevSlide();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nextSlide, prevSlide]);

  // ---- Scenes (session-lifetime presets) --------------------------------
  //
  // Explicit scope decision: scenes only need to persist for the duration
  // of the current studio session -- this in-memory React state is NOT
  // persisted to the backend/database, and does not survive a page reload.

  const saveScene = useCallback((name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const snapshot: Scene = {
      name: trimmed,
      layoutMode: layoutModeRef.current,
      themeId: themeIdRef.current,
      branding: {
        logoSize: brandingRef.current.logoSize,
        logoPosition: brandingRef.current.logoPosition,
        newsText: brandingRef.current.newsText,
        nameFontSize: brandingRef.current.nameFontSize,
        newsFontSize: brandingRef.current.newsFontSize,
      },
    };
    setScenes((prev) => [...prev.filter((s) => s.name !== trimmed), snapshot]);
    setActiveSceneName(trimmed);
    setStatus({ text: `Saved scene "${trimmed}".`, isError: false });
  }, []);

  const applyScene = useCallback((name: string) => {
    // Read from a ref, not inside a setState updater: updaters must be pure (StrictMode runs them twice).
    const scene = scenesRef.current.find((sc) => sc.name === name);
    if (!scene) return;
    setLayout(scene.layoutMode); // also starts the crossfade, which covers the style and branding change below
    if (scene.themeId && scene.themeId in THEME_BY_ID) {
      themeIdRef.current = scene.themeId;
      setThemeIdState(scene.themeId);
    }
    const sceneBranding: Branding = { ...DEFAULT_BRANDING, ...scene.branding };
    brandingRef.current.logoSize = sceneBranding.logoSize;
    brandingRef.current.logoPosition = sceneBranding.logoPosition === 'right' ? 'right' : 'left';
    brandingRef.current.newsText = sceneBranding.newsText;
    brandingRef.current.nameFontSize = sceneBranding.nameFontSize;
    brandingRef.current.newsFontSize = sceneBranding.newsFontSize;
    newsScrollXRef.current = null;
    setBranding(sceneBranding);
    setActiveSceneName(name);
    setStatus({ text: `Switched to scene "${name}".`, isError: false });
  }, [setLayout]);

  function waitForIceGatheringComplete(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (pc.iceGatheringState === 'complete') {
          pc.removeEventListener('icegatheringstatechange', check);
          resolve();
        }
      };
      pc.addEventListener('icegatheringstatechange', check);
      // WHIP is a single HTTP exchange, not trickle ICE -- cap the wait.
      setTimeout(resolve, 3000);
    });
  }

  // ---- Local recording (Pro): the composited picture + mixed audio, saved on the host's own computer ----
  const stopRecording = useCallback(async () => {
    const rec = recorderRef.current;
    if (!rec) return;
    recorderRef.current = null;
    setRecordingSince(null);
    try {
      const { fileName, savedToDisk, blob } = await rec.stop();
      setLastRecording({ fileName, savedToDisk, blob: blob ?? null });
      setStatus({ text: savedToDisk ? `Recording saved as ${fileName}.` : `Recording downloaded as ${fileName}.`, isError: false });
    } catch (err) {
      setStatus({ text: `Could not finish the recording: ${(err as Error).message}`, isError: true });
    }
  }, []);

  const startRecording = useCallback(async () => {
    if (recorderRef.current) return;
    if (!canRecord) {
      setStatus({ text: 'Recording to your computer is on the Pro plan.', isError: true });
      return;
    }
    if (!recordingSupported()) {
      setStatus({ text: 'This browser cannot record video. Try Chrome, Edge or Safari 17+.', isError: true });
      return;
    }
    try {
      ensureAudioMix();
      const audioCtx = audioContextRef.current;
      if (audioCtx && audioCtx.state !== 'running') await audioCtx.resume().catch(() => {});
      const tracks: MediaStreamTrack[] = [canvasRef.current!.captureStream(30).getVideoTracks()[0]];
      const audioTrack = audioDestinationRef.current?.stream.getAudioTracks()[0];
      if (audioTrack) tracks.push(audioTrack);
      const rec = await beginRecording({
        stream: new MediaStream(tracks),
        videoBitsPerSecond: RESOLUTIONS[resolution].maxBitrate,
        fileName: (ext) => recordingFileName(stream?.title, new Date(), ext),
        onError: (message) => {
          recorderRef.current = null;
          setRecordingSince(null);
          setStatus({ text: message, isError: true });
        },
      });
      recorderRef.current = rec;
      setLastRecording(null);
      setRecordingSince(Date.now());
      setStatus({ text: 'Recording to your computer. Press Stop recording when you are done.', isError: false });
    } catch (err) {
      if ((err as Error).message === 'cancelled') return; // the host closed the save dialog
      setStatus({ text: (err as Error).message || 'Could not start recording.', isError: true });
    }
  }, [canRecord, resolution, stream?.title]);

  // Free the GPU contexts used for green screen when the studio closes.
  useEffect(
    () => () => {
      participantsRef.current.forEach((p) => p.keyer?.dispose());
      segmenterRef.current?.close();
      segmenterRef.current = null;
    },
    [],
  );

  // Leaving the studio finishes the file (a crash still keeps what was written to disk).
  useEffect(() => () => void recorderRef.current?.stop().catch(() => {}), []);

  // Closing the tab mid-recording would lose it (download mode) or cut it short.
  useEffect(() => {
    if (recordingSince === null) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [recordingSince]);

  const hideGoLiveNotice = useCallback(() => {
    if (goLiveNoticeTimerRef.current) clearTimeout(goLiveNoticeTimerRef.current);
    goLiveNoticeTimerRef.current = null;
    setGoLiveNotice(false);
  }, []);

  /** `announce: false` is for quiet re-publishes (restoring a studio after a reload): the platforms are already showing the stream. */
  const goLive = useCallback(async (opts?: { announce?: boolean }) => {
    if (!stream?.whipUrl) {
      setStatus({ text: 'This stream has no publish URL yet.', isError: true });
      return;
    }
    setStatus({ text: 'Starting publish…', isError: false, busy: true });

    try {
      // No camera/mic yet is fine: the mix destination exists (silent) so the
      // publish always carries an audio track, and a mic connected later
      // simply starts flowing into it.
      ensureAudioMix();
      const audioCtx = audioContextRef.current;
      if (audioCtx && audioCtx.state !== 'running') await audioCtx.resume().catch(() => {});
      const videoTrack = canvasRef.current!.captureStream(30).getVideoTracks()[0];
      const audioTrack = audioDestinationRef.current ? audioDestinationRef.current.stream.getAudioTracks()[0] : null;

      const whipPc = new RTCPeerConnection({ iceServers: iceServersRef.current });
      whipPcRef.current = whipPc;
      const videoTransceiver = whipPc.addTransceiver(videoTrack, { direction: 'sendonly' });
      if (audioTrack) whipPc.addTransceiver(audioTrack, { direction: 'sendonly' });

      // Force H264 first (keep the rest as a fallback) for the broadest
      // compatibility with whatever's actually transcoding downstream of
      // our own WHIP endpoint (MediaMTX) -- not all RTMP destinations'
      // transcode pipelines handle VP8 even when the WHIP leg itself
      // accepts it at the SDP/ICE/transport level.
      if (typeof RTCRtpSender.getCapabilities === 'function') {
        const codecs = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
        const h264 = codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
        const rest = codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
        if (h264.length > 0) videoTransceiver.setCodecPreferences([...h264, ...rest]);
      }

      const offer = await whipPc.createOffer();
      await whipPc.setLocalDescription(offer);
      await waitForIceGatheringComplete(whipPc);

      const res = await fetch(stream.whipUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: whipPc.localDescription!.sdp,
      });
      if (!res.ok) throw new Error(`WHIP publish failed (${res.status})`);

      // The WHIP Location header can be relative -- resolve it against the
      // WHIP endpoint's own origin (MediaMTX), not this page's.
      const location = res.headers.get('Location');
      whipResourceUrlRef.current = location ? new URL(location, stream.whipUrl).toString() : null;
      const answerSdp = await res.text();
      await whipPc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      // WebRTC encoders default to a long keyframe interval; RTMP broadcast
      // destinations need one roughly every ~2s to recognize the stream at
      // all. Two different APIs exist across browser versions -- try both.
      const sender = videoTransceiver.sender;

      // Cap the encoder to the chosen resolution tier's bitrate -- the
      // canvas is already sized for it (see the <canvas> element's
      // width/height), this just stops the browser's own bitrate
      // heuristics from over- or under-shooting what that resolution
      // actually needs.
      const bitrateParams = sender.getParameters();
      if (bitrateParams.encodings && bitrateParams.encodings.length > 0) {
        bitrateParams.encodings[0].maxBitrate = RESOLUTIONS[resolution].maxBitrate;
        await sender.setParameters(bitrateParams).catch(() => {});
      }
      videoSenderRef.current = sender;
      await applyPicturePriority(sender, picturePriorityRef.current);

      const forceKeyFrame = () => {
        const s = sender as RTCRtpSender & { generateKeyFrame?: () => Promise<void> };
        if (typeof s.generateKeyFrame === 'function') {
          s.generateKeyFrame().catch(() => {});
          return;
        }
        const params = sender.getParameters();
        if (params.encodings && params.encodings.length > 0) {
          sender.setParameters(params).catch(() => {});
        }
      };
      // Fire one immediately rather than waiting for the first interval tick
      // -- MediaMTX's runOnReady ffmpeg pull starts probing the RTSP stream
      // as soon as the path goes online, and without an early keyframe
      // (carrying H264's SPS/PPS) it can give up probing before one ever
      // arrives, silently dropping every destination for that attempt
      // (confirmed live 2026-10-01 -- see MediaMtxService.buildRunOnReady).
      forceKeyFrame();
      forceKeyFrameRef.current = forceKeyFrame;
      if (!tickWorkerRef.current) keyFrameIntervalRef.current = setInterval(forceKeyFrame, 2000);
      // The live timer counts from the press of Go live; a quiet re-publish after a reload keeps the original start.
      const startedAt = opts?.announce === false ? (loadPersisted(stream.id).liveSince ?? Date.now()) : Date.now();
      savePersisted(stream.id, { wentLive: true, liveSince: startedAt });
      setLiveSince(startedAt);
      // The ad schedule counts from going live (a quiet re-publish after a reload keeps counting from the page opening).
      if (opts?.announce !== false) adLayerRef.current?.restartClock();

      setIsLive(true);
      setStatus({ text: 'LIVE — publishing.', isError: false });
      if (opts?.announce !== false) {
        setGoLiveNotice(true);
        if (goLiveNoticeTimerRef.current) clearTimeout(goLiveNoticeTimerRef.current);
        goLiveNoticeTimerRef.current = setTimeout(hideGoLiveNotice, GO_LIVE_NOTICE_MS);
      }
    } catch (err) {
      setStatus({ text: `Failed to go live: ${(err as Error).message}`, isError: true });
    }
  }, [stream, resolution, hideGoLiveNotice]);

  const setPicturePriority = useCallback((p: PicturePriority) => {
    picturePriorityRef.current = p;
    setPicturePriorityState(p);
    if (videoSenderRef.current) void applyPicturePriority(videoSenderRef.current, p);
  }, []);

  // While live: read what the encoder is really sending every ~2s (Chrome silently scales the picture
  // down when bandwidth/CPU is short and the host would otherwise never know).
  useEffect(() => {
    if (!isLive) {
      setSendQuality(null);
      return;
    }
    let stopped = false;
    let prev: { bytesSent: number; timestamp: number } | null = null;
    let polls = 0;
    const poll = async () => {
      try {
        const sender = videoSenderRef.current;
        if (!sender || typeof sender.getStats !== 'function') return;
        const cur = readOutboundVideo(await sender.getStats());
        if (stopped || !cur) return;
        const bitrateBps = bitrateBetween(prev, cur);
        prev = cur;
        polls += 1;
        const dims = canvasSizeFor(RESOLUTIONS[resolution], orientationRef.current);
        // The first few readings are the encoder ramping up from a small picture: not a problem yet.
        setSendQuality(classifySendQuality({ ...cur.sample, bitrateBps }, dims, { warmingUp: polls <= 3 }));
      } catch {
        // getStats unsupported or failing: simply show nothing.
      }
    };
    void poll();
    const t = setInterval(() => void poll(), 2000);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [isLive, resolution]);

  const endStream = useCallback(async () => {
    await stopRecording();
    hideGoLiveNotice();
    setEnding(true);
    endingStreamRef.current = true;
    setStatus({ text: 'Ending stream…', isError: false, busy: true });

    forceKeyFrameRef.current = null;
    if (keyFrameIntervalRef.current) {
      clearInterval(keyFrameIntervalRef.current);
      keyFrameIntervalRef.current = null;
    }

    if (whipResourceUrlRef.current) {
      try {
        await fetch(whipResourceUrlRef.current, { method: 'DELETE' });
      } catch (err) {
        console.warn("Best-effort WHIP teardown failed (backend end() will still tear down the relay)", err);
      }
    }

    let ended = false;
    try {
      if (!stream) throw new Error('No stream loaded');
      const res = await fetch(`/api/streams/${stream.id}/end`, { method: 'POST', credentials: 'include' });
      if (!res.ok) throw new Error(`Failed to end stream (${res.status})`);
      ended = true;
      savePersisted(stream.id, { wentLive: false, liveSince: null });
      setLiveSince(null);
      setStreamEnded(true);
      setStatus({ text: 'Stream ended.', isError: false });
    } catch (err) {
      setStatus({ text: (err as Error).message, isError: true });
      setEnding(false);
    }

    whipPcRef.current?.close();
    // Stop the screen-capture track explicitly so the browser's own
    // "sharing your screen" indicator clears too, not just our connections.
    participantsRef.current.get(SCREEN_SHARE_ID)?.videoTrack?.stop();
    participantsRef.current.get(SCREEN_SHARE_ID)?.audioTrack?.stop();
    for (const p of participantsRef.current.values()) p.pc?.close();
    socketRef.current?.disconnect();

    // No automatic redirect: the page shows a persistent end screen (Return to Home, watch links, recording download).
    return ended;
  }, [stream, stopRecording]);

  /**
   * A scheduled stream has no platform broadcasts or publish URL until it's
   * started. Starting it provisions them and flips it LIVE; the host then
   * goes live (publishes) as usual.
   */
  const startScheduledStream = useCallback(async () => {
    if (!stream || startingScheduled) return;
    setStartingScheduled(true);
    try {
      const started = await startStream(stream.id);
      setStream((prev) => (prev ? { ...prev, ...started } : started));
      setStatus({ text: 'Stream started — press Go live when you are ready.', isError: false });
    } catch (err) {
      setStatus({ text: err instanceof ApiError ? err.message : 'Failed to start the stream.', isError: true, failures: err instanceof ApiError && err.destinations.length > 0 ? err.destinations : undefined });
    } finally {
      setStartingScheduled(false);
    }
  }, [stream, startingScheduled]);

  /**
   * Brings a reloaded/crashed host page back on air: camera first (so
   * there's something to composite), the audio context resumed (browsers
   * start it suspended until a user gesture -- silent publish otherwise),
   * then re-publish to the same WHIP URL. The backend is already showing
   * the "technical difficulties" slate and keeps the stream LIVE for up
   * to 5 minutes (see GlitchRecoveryService); the first frames this
   * publishes replace it. Safe to call repeatedly -- each step is skipped
   * if it's already done.
   */
  const resumeLive = useCallback(async () => {
    // Camera is best-effort: if it can't start (denied, no device, or no user
    // gesture after a reload) the branded slide keeps the stream on air.
    if (!participantsRef.current.has('local')) await startCamera();

    const ctx = audioContextRef.current;
    if (ctx && ctx.state !== 'running') await ctx.resume().catch(() => {});
    setAudioBlocked(ctx ? ctx.state !== 'running' : false);

    // Record only has nothing to re-publish: the camera and the audio context are all there is to bring back.
    if (stream?.recordOnly) return;
    if (!whipPcRef.current || whipPcRef.current.connectionState === 'failed' || whipPcRef.current.connectionState === 'closed') {
      await goLive({ announce: false });
    }
  }, [startCamera, goLive, stream?.recordOnly]);

  // Track the audio context's state so the page can offer a one-click fix
  // if the browser kept it suspended (autoplay policy).
  useEffect(() => {
    const ctx = audioContextRef.current;
    if (!ctx) return;
    const onChange = () => setAudioBlocked(ctx.state !== 'running');
    ctx.addEventListener('statechange', onChange);
    return () => ctx.removeEventListener('statechange', onChange);
  }, [cameraStarted]);

  // A host reloading mid-show: this browser already took this stream live
  // before (persisted flag) and the backend still has it LIVE, so don't
  // wait for a manual "Go live" -- re-publish straight away. A first visit
  // to a freshly created stream (also status LIVE server-side) never has
  // the flag, so it still waits for the host to press the button.
  useEffect(() => {
    if (!stream || stream.status !== 'live' || !stream.whipUrl || loading) return;
    if (autoResumeTriedRef.current) return;
    if (!loadPersisted(stream.id).wentLive) return;
    autoResumeTriedRef.current = true;
    setResumeAttempted(true);
    const restoring = 'Stream is still live — restoring your studio…';
    setStatus({ text: restoring, isError: false, busy: true });
    // Whatever resuming ends up doing, this message must not outlive it.
    void resumeLive().finally(() => setStatus((cur) => (cur?.text === restoring ? { text: 'Studio restored.', isError: false } : cur)));
  }, [stream, loading, resumeLive]);

  // "Leave this page? You're live" -- a reload/close mid-show drops the
  // broadcast to the slate until the host is back. Not while ending: End
  // stream deliberately redirects away.
  useEffect(() => {
    // Record only has no "live" moment: the session (billed hours, guests in the room) runs from the moment the studio is open.
    if ((!isLive && !stream?.recordOnly) || ending || streamEnded) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isLive, ending, streamEnded, stream?.recordOnly]);

  // ---- Support remote control (see supportControl.ts and .claude/docs/studio.md) ----------------------------------

  // The host's own setters, exactly the functions the UI calls (so persistence, canvas redraw and kit loading behave as
  // if the host clicked). Re-assigned every render so the receiver always sees the current closures.
  const supportControls: HostControls = {
    adsPlan: () => adsPlan,
    adHasMedia: (p) => adLayerRef.current!.info(p).hasMedia,
    setLayout: (id) => setLayout(id as LayoutMode),
    setAdManual,
    setAdEnabled,
    setAdSchedule,
    setAdsShrink,
    hasKit: (id) => brandKits.some((k) => k.id === id),
    applyKit: async (id) => {
      const kit = brandKits.find((k) => k.id === id);
      if (kit) await applyBrandKit(kit);
    },
    tickerText: () => brandingRef.current.newsText,
    setTicker: setNewsText,
    canLowerThird: () => canLowerThirdRef.current,
    lowerThird: () => lowerThirdRef.current,
    setLowerThird,
    showLowerThird,
    hideLowerThird,
    clock: () => clockRef.current,
    setClock,
    setLogoPosition,
    setLogoSize,
    setWallpaperDim,
  };
  const supportControlsRef = useRef<HostControls>(supportControls);
  supportControlsRef.current = supportControls;

  const publishSupportStateRef = useRef<() => void>(() => undefined);
  publishSupportStateRef.current = () => {
    const socket = socketRef.current;
    if (!socket || !supportWatchingRef.current) return;
    socket.emit('support:state', { rev: ++supportRevRef.current, state: currentSupportState() });
  };

  function currentSupportState() {
    return buildSupportState({
      layout: layoutMode,
      orientation: stream?.orientation ?? 'landscape',
      adsPlan,
      ads: adsUi,
      adsShrink,
      kits: brandKits,
      activeKitId,
      tickerText: branding.newsText,
      tickerStash: supportTickerStashRef.current.text,
      lowerThird,
      lowerThirdLive,
      canLowerThird,
      clock,
      logoPosition: branding.logoPosition,
      logoSize: branding.logoSize,
      hasLogo: !!brandingRef.current.logoImg,
      wallpaperDim,
      hasWallpaper: wallpaper !== null,
    });
  }

  // After every state commit: note which controllable settings the HOST just changed (conflict rule), and, once a
  // support session is watching, publish a debounced snapshot (only the controllable settings, no secrets or media).
  const supportSnapshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    supportTrackerRef.current.observe(trackedValues(currentSupportState()), Date.now());
    if (!supportWatchingRef.current) return;
    if (supportSnapshotTimerRef.current) clearTimeout(supportSnapshotTimerRef.current);
    supportSnapshotTimerRef.current = setTimeout(() => publishSupportStateRef.current(), SNAPSHOT_DEBOUNCE_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutMode, adsUi, adsShrink, brandKits, activeKitId, branding, lowerThird, lowerThirdLive, canLowerThird, clock, wallpaperDim, wallpaper, adsPlan, stream]);
  useEffect(
    () => () => {
      if (supportSnapshotTimerRef.current) clearTimeout(supportSnapshotTimerRef.current);
    },
    [],
  );

  supportHandlersRef.current = {
    request: () => {
      supportWatchingRef.current = true;
      publishSupportStateRef.current();
    },
    command: (raw) => {
      const cmd = raw as Partial<RelayedSupportCommand> | null;
      // Only a server-relayed command is acted on; anything malformed is ignored (the server already validated it).
      if (!cmd || cmd.source !== 'support-session' || typeof cmd.id !== 'string' || typeof cmd.type !== 'string' || typeof cmd.payload !== 'object' || cmd.payload === null) return;
      const { id } = cmd;
      supportWatchingRef.current = true;
      const receivedPerf = performance.now();
      // One at a time, in order (a brand kit loads files asynchronously).
      supportQueueRef.current = supportQueueRef.current.then(async () => {
        let result: { ok: boolean; error?: string };
        try {
          // Too old (it waited behind a slow command, or travelled for long): the controller was already told it timed out.
          if (isStaleCommand(cmd.at, receivedPerf, performance.now(), Date.now())) throw new Error('The command was too old to apply');
          result = await applySupportCommand(cmd as RelayedSupportCommand, {
            controls: supportControlsRef.current,
            tracker: supportTrackerRef.current,
            now: Date.now,
            tickerStash: supportTickerStashRef.current,
          });
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message.slice(0, 100) : 'Could not apply it' };
        }
        socketRef.current?.emit('support:ack', { id, ok: result.ok, ...(result.ok ? {} : { error: result.error }), appliedAt: Date.now() });
        setTimeout(() => publishSupportStateRef.current(), SNAPSHOT_DEBOUNCE_MS);
      });
    },
  };

  // ---- QR code widget -------------------------------------------------------
  // Default target: the first destination's watch link once one is known, else a YouTube/Facebook permanent live link.
  const defaultQrUrl =
    destinations.find((d) => d.watchUrl)?.watchUrl ??
    destinations.map((d) => connectionById.get(d.platformConnectionId)?.liveLinkUrl).find((u): u is string => !!u) ??
    '';
  const qrText = qr.text.trim() || defaultQrUrl;
  const qrMatrixMemo = useMemo(() => qrMatrix(qrText), [qrText]);
  // The draw loop reads this ref every frame (it never re-subscribes to React state).
  qrDrawRef.current = { shown: qrShown, matrix: qrMatrixMemo, corner: qr.corner, size: qr.size };
  const setQr = (patch: Partial<QrSettings>) => {
    setQrState((cur) => {
      const next = { ...cur, ...patch };
      if (streamIdRef.current) savePersisted(streamIdRef.current, { qr: next });
      return next;
    });
  };
  const setQrShownAndRef = (on: boolean) => setQrShown(on);

  // Record only: nothing is published, so "on air" is simply "the recorder is running" (and the timer counts from its start).
  const recordOnly = !!stream?.recordOnly;
  return {
    canvasRef,
    loading,
    loadError,
    needsLogin,
    stream,
    status,
    dismissStatus,
    inviteMessage,
    lastInvite,
    maxGuests,
    liveSince: recordOnly ? recordingSince : liveSince,
    recordOnly,
    streamEnded,
    lastRecording,
    qr,
    qrShown,
    defaultQrUrl,
    participants: participantsView,
    layoutMode,
    orientation: (stream?.orientation ?? 'landscape') as StreamOrientation,
    themeId,
    slides,
    slideIndex,
    wallpaper,
    wallpaperFocus,
    wallpaperDim,
    resolution,
    picturePriority,
    sendQuality,
    maxResolution,
    brandKits,
    activeKitId,
    canBrandLibrary,
    adsPlan,
    ads: adsUi,
    adsShrink,
    clock,
    clockKitId,
    canRecord,
    canChromaKey,
    canLowerThird,
    lowerThird,
    lowerThirdLive,
    lowerThirdPresets,
    headline,
    cutoutState,
    cutoutError,
    recordingSince,
    cameraStarting,
    cameraStarted,
    cameraDevices,
    micDevices,
    cameraId,
    micId,
    switchingDevice,
    isLive,
    goLiveNotice,
    ending,
    screenSharing,
    branding,
    logoStill,
    scenes,
    activeSceneName,
    destinations,
    connectionById,
    pinnedId,
    audioBlocked,
    resumeAttempted,
    startingScheduled,
    actions: {
      startScheduledStream,
      resumeLive,
      startCamera,
      selectCamera,
      selectMic,
      flipCamera,
      refreshDevices,
      createInviteLink,
      setQr,
      setQrShown: setQrShownAndRef,
      toggleLayout,
      setLayout,
      setResolution,
      setPicturePriority,
      goLive,
      dismissGoLiveNotice: hideGoLiveNotice,
      startRecording,
      stopRecording,
      endStream,
      toggleParticipantAudio,
      toggleParticipantVideo,
      togglePin,
      toggleOnStage,
      dropParticipant,
      setLogoFile,
      applyBrandKit,
      setAdEnabled,
      setAdsShrink,
      setAdSchedule,
      setAdShowSec,
      setAdManual,
      moveAd,
      adTiming,
      adCurrent,
      setAdFile,
      useKitAd,
      setLogoSize,
      setLogoPosition,
      setClock,
      applyKitClock,
      setNewsText,
      setNameFontSize,
      setNewsFontSize,
      setTheme,
      setChroma,
      setChromaPreview,
      getChromaMask,
      setChromaBackground,
      setWallpaperFile,
      clearWallpaper,
      setWallpaperFocus,
      setWallpaperDim,
      addSlides,
      clearSlides,
      nextSlide,
      prevSlide,
      gotoSlide,
      startScreenShare,
      stopScreenShare,
      saveScene,
      applyScene,
      setLowerThird,
      setHeadline,
      showLowerThird,
      hideLowerThird,
      saveLowerThirdPreset,
      deleteLowerThirdPreset,
      playLowerThirdPreset,
    },
  };
}
