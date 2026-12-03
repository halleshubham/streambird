import { NameBadge } from '../../components/NameBadge';
import { formatWhen } from '../../lib/schedule';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { THUMBNAIL_NOTICE_EVENT, clearThumbnailNotice, readThumbnailNotice } from '../../lib/thumbnailNotice';
import {
  Camera,
  Copy,
  LayoutGrid,
  Focus,
  Radio,
  X,
  PhoneOff,
  UserX,
  Mic,
  MicOff,
  Video,
  VideoOff,
  Image as ImageIcon,
  MonitorUp,
  MonitorOff,
  Save,
  Clapperboard,
  ExternalLink,
  Pin,
  PinOff,
  Eye,
  EyeOff,
  Gauge,
  Palette,
  Layers,
  Trash2,
  ImagePlus,
  Lock,
  Check,
  Circle,
  Square,
  TextCursorInput,
  Users,
  Megaphone,
  Settings2,
  RefreshCw,
  SlidersHorizontal,
  Clock,
  CircleHelp,
  NotebookPen,
  MessageSquare,
  Shapes,
} from 'lucide-react';
import { useHostStudio, RESOLUTIONS, MAX_SLIDES } from '../../studio/useHostStudio';
import { SlideControls } from '../../components/SlideControls';
import { ChromaPanel } from '../../components/ChromaPanel';
import { LowerThirdPanel } from '../../components/LowerThirdPanel';
import { AdsPanel } from '../../components/AdsPanel';
import { StudioTour, markStudioTourSeen, studioTourSeen } from '../../components/StudioTour';
import type { StreamResolution, LayoutMode } from '../../studio/useHostStudio';
import { HEADLINE_MAX_LENGTH } from '../../studio/newsDebate';
import { BRANDING_RANGES, LAYOUTS, LAYOUT_BY_ID, THEMES, WALLPAPER_RANGES, aspectLabel, canvasSizeFor, describeWallpaperFit, getTheme } from '../../studio/compose';
import { PlatformBadge, PLATFORM_LABELS } from '../../components/PlatformBadge';
import type { Platform, PlatformConnection, StreamStatusDestination } from '../../types/api';
import { BirdLoader } from '../../components/BirdLoader';
import { DocsLink } from '../../components/DocsLink';
import { DestinationFailures } from '../../components/DestinationFailures';
import { formatElapsed } from '../../studio/recorder';
import { BirdBusy, isInProgress } from '../../components/BirdBusy';
import { isTouchDevice } from '../../studio/cameraDevices';
import { createPreset } from '../../api/presets';
import { ApiError } from '../../api/client';
import type { PresetConfig } from '../../types/api';
import { confirm } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { animatedNotice } from '../../studio/animatedImage';
import { ClockFields } from '../../components/ClockFields';
import { SupportControlPage } from './SupportControlPage';
import { offAdPlacements } from '../../studio/adOff';
import { UploadLoader } from '../../components/UploadLoader';
import { CommentsPanel, EndScreen, InviteShare, NotesPanel, QrPanel, StageBadges } from '../../components/StudioWidgets';
import { totalViewers } from '../../studio/stageBadges';
import { docsUrl } from '../../docs';
import { STUDIO_TIPS } from '../../lib/tips';
import { useUpload } from '../../lib/useUpload';
import '../../styles/studio.css';

const RESOLUTION_ORDER: StreamResolution[] = ['sd', 'hd', 'fhd', 'qhd'];

/** "YouTube and Twitch", "YouTube, Facebook and Twitch", or "Your platforms" when none are known yet. */
function goLiveNames(destinations: StreamStatusDestination[], byId: Map<string, PlatformConnection>): string {
  const names = [...new Set(destinations.map((d) => byId.get(d.platformConnectionId)?.platform).filter((p): p is Platform => !!p).map((p) => PLATFORM_LABELS[p]))];
  if (names.length === 0) return 'Your platforms';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

type SideTabId = 'people' | 'look' | 'titles' | 'scenes' | 'ads' | 'widgets' | 'comments' | 'notes';
const SIDE_TAB_KEY = 'streambird:studio:sidetab:v1';
const DRAWER_KEY = 'streambird:studio:drawer:v1';
const PHONE_QUERY = '(max-width: 720px)';

/** True on a phone-width screen; the studio moves a few controls between the top bar and the bottom dock. */
function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY);
    const on = () => setPhone(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return phone;
}
const SIDE_TABS: Array<{ id: SideTabId; label: string; icon: typeof Users }> = [
  { id: 'people', label: 'People', icon: Users },
  { id: 'look', label: 'Look', icon: Palette },
  { id: 'titles', label: 'Banners', icon: TextCursorInput }, // was "Titles": the id (and its element ids) stay, only the label changed
  { id: 'scenes', label: 'Scenes', icon: Clapperboard },
  { id: 'ads', label: 'Ads', icon: Megaphone },
  { id: 'widgets', label: 'Widgets', icon: Shapes },
  { id: 'comments', label: 'Comments', icon: MessageSquare },
  { id: 'notes', label: 'Notes', icon: NotebookPen },
];

/**
 * In a superadmin support session the host studio is never opened (no camera, no host token, no publishing): act mode
 * gets the control-only page, view mode a plain note. Everyone else gets the host studio, exactly as before.
 */
export function HostStudioPage() {
  const { streamId } = useParams<{ streamId: string }>();
  const { impersonation, status } = useAuth();
  if (status === 'loading') {
    return (
      <div className="studio-page studio-shell">
        <BirdLoader loading compact />
      </div>
    );
  }
  if (impersonation) return <SupportControlPage streamId={streamId} mode={impersonation.mode} />;
  return <HostStudio />;
}

function HostStudio() {
  const { streamId } = useParams<{ streamId: string }>();
  const { impersonation } = useAuth();
  const { upload: wallpaperLoading, uploading: wallpaperBusy, run: runWallpaper } = useUpload();
  const [thumbnailNotice, setThumbnailNotice] = useState<string[]>([]);
  useEffect(() => {
    if (!streamId) return;
    const load = () => setThumbnailNotice(readThumbnailNotice(streamId));
    load();
    const onEvent = (e: Event) => {
      if ((e as CustomEvent<string>).detail === streamId) load();
    };
    window.addEventListener(THUMBNAIL_NOTICE_EVENT, onEvent);
    return () => window.removeEventListener(THUMBNAIL_NOTICE_EVENT, onEvent);
  }, [streamId]);
  const [requireInvitePassword, setRequireInvitePassword] = useState(false);
  const [invitePassword, setInvitePassword] = useState('');
  // The password that new invite links actually use. Typing in the box changes nothing until Save.
  const [savedInvitePassword, setSavedInvitePassword] = useState('');
  const [inviteOptionsOpen, setInviteOptionsOpen] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [chromaOpenId, setChromaOpenId] = useState<string | null>(null);
  const navigate = useNavigate();
  const [inviteOptionsNote, setInviteOptionsNote] = useState<string | null>(null);
  const [copiedDestinationId, setCopiedDestinationId] = useState<string | null>(null);
  const {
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
    liveSince,
    recordOnly,
    streamEnded,
    lastRecording,
    qr,
    qrShown,
    defaultQrUrl,
    participants,
    layoutMode,
    orientation,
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
    adsShrink,
    clock,
    clockKitId,
    ads,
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
    audioBlocked,
    resumeAttempted,
    startingScheduled,
    actions,
  } = useHostStudio(streamId);
  // "On air": live for a normal stream; for record only (nothing is published) it is simply the recorder running.
  const onAir = recordOnly ? recordingSince !== null : isLive;
  // Some destinations could not be set up while others went live: a non-blocking warning with the reasons (dismissible).
  const [failureWarnDismissed, setFailureWarnDismissed] = useState(false);
  const failedDestinations = destinations.flatMap((d) => {
    const c = connectionById.get(d.platformConnectionId);
    return d.status === 'failed' && c ? [{ key: d.id, platform: c.platform, label: c.label, message: d.errorMessage ?? 'It could not be set up.' }] : [];
  });
  const adsOffCount = adsPlan === 'custom' ? offAdPlacements(ads).length : 0; // dot on the Ads tab while a loaded ad is switched off
  const canvasSize = canvasSizeFor(RESOLUTIONS[resolution], orientation);
  const localMuted = participants.find((p) => p.id === 'local')?.audioEnabled === false;
  // On a phone the side panels sit behind one "Customize" button (a sheet above the bar); on wide screens they stay beside the picture.
  // Desktop: the Customize drawer starts open (remembered once the host closes it). Phone: a sheet, closed until asked for.
  const isPhone = useIsPhone();
  const [customizeOpen, setCustomizeOpenRaw] = useState(() => {
    try {
      return !window.matchMedia(PHONE_QUERY).matches && localStorage.getItem(DRAWER_KEY) !== 'closed';
    } catch {
      return !window.matchMedia(PHONE_QUERY).matches;
    }
  });
  const setCustomizeOpen = (open: boolean | ((o: boolean) => boolean)) => {
    setCustomizeOpenRaw((cur) => {
      const next = typeof open === 'function' ? open(cur) : open;
      try {
        if (!window.matchMedia(PHONE_QUERY).matches) localStorage.setItem(DRAWER_KEY, next ? 'open' : 'closed');
      } catch {
        // best-effort
      }
      return next;
    });
  };

  // "Go live now" on a preset card opens the studio with the camera already on (the host still presses Go live to publish).
  const location = useLocation();
  const routeState = (location.state ?? null) as { autoCamera?: boolean; offerPreset?: PresetConfig } | null;
  const cameraAutoStarted = useRef(false);
  useEffect(() => {
    if (!routeState?.autoCamera || cameraAutoStarted.current || loading || !stream || cameraStarted) return;
    cameraAutoStarted.current = true;
    void actions.startCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeState?.autoCamera, loading, stream, cameraStarted]);

  // After the first stream made from the setup form, offer to keep those settings as a preset.
  const [offer, setOffer] = useState<PresetConfig | null>(routeState?.offerPreset ?? null);
  const [offerName, setOfferName] = useState('');
  const [offerBusy, setOfferBusy] = useState(false);
  const [offerNote, setOfferNote] = useState<string | null>(null);
  async function saveOffer() {
    if (!offer) return;
    const name = offerName.trim();
    if (!name) return setOfferNote('Give the preset a name.');
    setOfferBusy(true);
    try {
      await createPreset(name, offer);
      setOffer(null);
      setOfferNote(`Saved "${name}". Next time, go live in one tap from Home.`);
    } catch (e) {
      setOfferNote(e instanceof ApiError ? e.message : 'Could not save the preset.');
    } finally {
      setOfferBusy(false);
    }
  }

  // First-run tour: offered once per browser, only for a stream that can go live right now.
  const [tourOpen, setTourOpen] = useState(false);
  const tourOffered = useRef(false);
  useEffect(() => {
    if (loading || !stream?.whipUrl || tourOffered.current || studioTourSeen()) return;
    tourOffered.current = true;
    const t = setTimeout(() => setTourOpen(true), 700);
    return () => clearTimeout(t);
  }, [loading, stream?.whipUrl]);
  // The panels beside the picture (People, Look, Banners, Scenes, Ads, Widgets, Notes): one open at a time, so nothing needs scrolling to reach.
  const [sideTab, setSideTab] = useState<SideTabId>(() => {
    try {
      const saved = localStorage.getItem(SIDE_TAB_KEY);
      return SIDE_TABS.some((t) => t.id === saved) ? (saved as SideTabId) : 'people';
    } catch {
      return 'people';
    }
  });
  const chooseSideTab = (id: SideTabId) => {
    setSideTab(id);
    try {
      localStorage.setItem(SIDE_TAB_KEY, id);
    } catch {
      // best-effort
    }
  };
  const onSideTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = SIDE_TABS.findIndex((t) => t.id === sideTab);
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % SIDE_TABS.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + SIDE_TABS.length) % SIDE_TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = SIDE_TABS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    chooseSideTab(SIDE_TABS[next].id);
    document.getElementById(`studio-tab-${SIDE_TABS[next].id}`)?.focus();
  };
  // Keep the side panels just under the sticky top bar, whatever height it wraps to.
  const [topbarOffset, setTopbarOffset] = useState(110);
  useEffect(() => {
    const el = document.querySelector('.studio-topbar');
    if (!el) return;
    const measure = () => setTopbarOffset(Math.round(el.getBoundingClientRect().height) + 20);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, stream?.id]);

  const closeTour = () => {
    markStudioTourSeen();
    setTourOpen(false);
  };
  const onStageCount = participants.filter((p) => p.onStage && !p.isScreenShare).length;

  const passwordUnsaved = requireInvitePassword && invitePassword.trim() !== savedInvitePassword;

  function saveInvitePassword() {
    const value = invitePassword.trim();
    if (!value) {
      setInviteOptionsNote('Type a password first.');
      return;
    }
    setSavedInvitePassword(value);
    setInviteOptionsNote(null);
  }

  function toggleInvitePassword(on: boolean) {
    setRequireInvitePassword(on);
    setInviteOptionsNote(null);
    if (!on) {
      setSavedInvitePassword('');
      setInvitePassword('');
    }
  }

  function createInvite() {
    if (requireInvitePassword && passwordUnsaved) {
      setInviteOptionsOpen(true);
      setInviteOptionsNote(savedInvitePassword ? 'You changed the password but have not saved it. Press Save, then create the invite.' : 'Press Save to set the password, then create the invite.');
      return;
    }
    // The invite is copied as before; the popover then opens with Email / WhatsApp / Copy buttons for it.
    void actions.createInviteLink(requireInvitePassword ? savedInvitePassword : undefined).then((url) => {
      if (url) setInviteOptionsOpen(true);
    });
  }

  // The invite popover (it opens by itself after an invite is made) closes on Escape or a click anywhere outside it.
  useEffect(() => {
    if (!inviteOptionsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.('.studio-invite-group')) setInviteOptionsOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setInviteOptionsOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [inviteOptionsOpen]);

  async function copyWatchUrl(id: string, url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedDestinationId(id);
      setTimeout(() => setCopiedDestinationId((cur) => (cur === id ? null : cur)), 2000);
    } catch {
      // Clipboard access can be denied (permissions, non-HTTPS, etc.) --
      // not worth surfacing as an error, the Watch link still works.
    }
  }

  const layoutToggle = (
          <button
            type="button"
            className="tb-btn"
            aria-label="Toggle layout"
            title={`Toggle layout (now ${layoutMode})`}
            onClick={actions.toggleLayout}
          >
            {layoutMode === 'grid' ? <LayoutGrid size={18} /> : <Focus size={18} />} <span className="tb-label tb-label--wide">Layout</span>
          </button>
  );
  const recordControl = (
          <RecordButton
            canRecord={canRecord}
            since={recordingSince}
            onStart={() => void actions.startRecording()}
            onStop={() => void actions.stopRecording()}
          />
  );
  const devicesControl = (
        <div className={`studio-topbar-group studio-devices-group${isPhone ? '' : ' studio-devices-group--dock'}`}>
          {cameraStarted && isTouchDevice() && cameraDevices.filter((c) => c.id).length > 1 && (
            <button
              type="button"
              className="tb-btn tb-btn--icon"
              aria-label="Flip camera"
              title="Switch between the front and back camera"
              disabled={switchingDevice}
              onClick={() => void actions.flipCamera()}
            >
              <RefreshCw size={16} />
            </button>
          )}
          <button
            type="button"
            className="tb-btn tb-btn--icon"
            aria-label="Choose camera and microphone"
            aria-expanded={devicesOpen}
            title={`Camera: ${cameraDevices.find((c) => c.id === cameraId)?.label ?? 'default'} / Microphone: ${micDevices.find((m) => m.id === micId)?.label ?? 'default'}`}
            onClick={() => setDevicesOpen((o) => !o)}
          >
            <Settings2 size={16} />
          </button>
          {devicesOpen && (
            <div className="studio-popover" role="dialog" aria-label="Camera and microphone">
              {cameraDevices.some((c) => c.id) ? (
                <>
                  <label className="studio-device-row">
                    <span>Camera</span>
                    <select
                      id="cameraSelect"
                      aria-label="Camera"
                      value={cameraId ?? ''}
                      disabled={switchingDevice}
                      onChange={(e) => void actions.selectCamera(e.target.value)}
                    >
                      {!cameraId && <option value="">{cameraStarted ? 'Default camera' : 'Choose a camera…'}</option>}
                      {cameraDevices.filter((c) => c.id).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="studio-device-row">
                    <span>Microphone</span>
                    <select
                      id="micSelect"
                      aria-label="Microphone"
                      value={micId ?? ''}
                      disabled={switchingDevice}
                      onChange={(e) => void actions.selectMic(e.target.value)}
                    >
                      {!micId && <option value="">Default microphone</option>}
                      {micDevices.filter((m) => m.id).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="studio-popover-note">
                    {cameraStarted ? 'Switching keeps your stream running.' : 'Picking a camera turns it on.'} Your choice is remembered on this computer.
                  </p>
                </>
              ) : (
                <p className="studio-popover-note">Turn your camera on first. Your browser then shows the cameras and microphones you can choose from.</p>
              )}
            </div>
          )}
        </div>
  );
  const inviteControls = (
        <div className="studio-topbar-group studio-invite-group">
          <button type="button" className="tb-btn" data-tour="invite" aria-label="Create guest invite" title="Create a guest invite link and copy it" onClick={createInvite}>
            <Copy size={18} /> <span className="tb-label">Invite</span>
          </button>
          <button
            type="button"
            className={`tb-btn tb-btn--icon${requireInvitePassword && savedInvitePassword ? ' tb-btn--on' : ''}`}
            aria-label="Invite password options"
            aria-expanded={inviteOptionsOpen}
            title={requireInvitePassword && savedInvitePassword ? 'Invite links need a password' : 'Set a password for invite links'}
            onClick={() => setInviteOptionsOpen((o) => !o)}
          >
            <Lock size={16} />
          </button>
          {inviteOptionsOpen && (
            <div className="studio-popover" role="dialog" aria-label="Invite link settings">
              <InviteShare invite={lastInvite} title={stream?.title ?? 'my stream'} maxGuests={maxGuests} />
              <label className="checkbox-row">
                <input type="checkbox" checked={requireInvitePassword} onChange={(e) => toggleInvitePassword(e.target.checked)} />
                Require a password to join
              </label>
              {requireInvitePassword && (
                <>
                  <div className="studio-password-row">
                    <input
                      type="text"
                      aria-label="Invite password"
                      placeholder="Invite password"
                      autoComplete="off"
                      value={invitePassword}
                      onChange={(e) => {
                        setInvitePassword(e.target.value);
                        setInviteOptionsNote(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') saveInvitePassword();
                      }}
                    />
                    <button type="button" className="icon-btn" disabled={!invitePassword.trim() || !passwordUnsaved} onClick={saveInvitePassword}>
                      <Save size={16} /> Save
                    </button>
                  </div>
                  {savedInvitePassword && !passwordUnsaved ? (
                    <p className="studio-popover-note studio-popover-note--ok">
                      <Check size={14} /> Password saved. Every new guest invite asks for it.
                    </p>
                  ) : (
                    <p className="studio-popover-note">Press Save (or Enter) to use this password. Nothing changes until you do.</p>
                  )}
                </>
              )}
              {inviteOptionsNote && <p className="studio-popover-note studio-popover-note--warn">{inviteOptionsNote}</p>}
              <p className="studio-popover-note">
                {requireInvitePassword ? 'Invite links you already copied keep the setting they were made with.' : 'Guests can join with the link alone.'}
              </p>
            </div>
          )}
        </div>
  );
  const selectControls = (
        <div className="studio-topbar-group studio-topbar-selects">
          <label className="studio-resolution-select" title={onAir ? (recordOnly ? 'Locked while recording' : 'Locked while live -- end the stream to change it') : 'Stream quality'}>
            <Gauge size={16} />
            <select
              aria-label="Stream quality"
              value={resolution}
              disabled={onAir || recordingSince !== null}
              onChange={(e) => actions.setResolution(e.target.value as StreamResolution)}
            >
              {Object.entries(RESOLUTIONS)
                .filter(([value]) => RESOLUTION_ORDER.indexOf(value as StreamResolution) <= RESOLUTION_ORDER.indexOf(maxResolution))
                .map(([value, r]) => {
                  const dims = canvasSizeFor(r, orientation);
                  return (
                    <option key={value} value={value}>
                      {orientation === 'portrait' ? `${r.label.replace(/\s*\(.*\)/, '')} vertical (${dims.width}x${dims.height})` : r.label}
                    </option>
                  );
                })}
            </select>
          </label>
          <label className="tb-select" title="Layout">
            <LayoutGrid size={16} />
            <select id="layoutSelect" aria-label="Layout" value={layoutMode} onChange={(e) => actions.setLayout(e.target.value as LayoutMode)}>
              {[...new Set(LAYOUTS.map((l) => l.group))].map((group) => (
                <optgroup key={group} label={group}>
                  {LAYOUTS.filter((l) => l.group === group).map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label
            className="tb-select"
            title={
              getTheme(themeId).id === 'vanilla'
                ? 'Canvas style. Vanilla is the original plain look; styles show around the tiles of the framed layouts.'
                : 'Canvas style, shown around the tiles of the framed layouts (Grid and Spotlight fill the whole frame).'
            }
          >
            <Palette size={16} />
            <select id="themeSelect" aria-label="Canvas style" value={themeId} onChange={(e) => actions.setTheme(e.target.value)}>
              {[...new Set(THEMES.map((t) => t.group))].map((group) => (
                <optgroup key={group} label={group}>
                  {THEMES.filter((t) => t.group === group).map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
        </div>
  );

  if (needsLogin) {
    return (
      <div className="studio-page studio-shell">
        <p>
          You need to be logged in. <a href="/login">Log in</a>
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="studio-page studio-shell">
        <BirdLoader loading compact label="Entering the studio…" tips={STUDIO_TIPS} />
      </div>
    );
  }

  if (loadError || !stream) {
    return (
      <div className="studio-page studio-shell">
        <p className="error">{loadError ?? 'Could not load this stream.'}</p>
        {impersonation && (
          <p data-testid="studio-support-note">
            The live studio cannot be opened during a support session. <Link to="/dashboard">Back to Home</Link>
          </p>
        )}
      </div>
    );
  }

  return (
    <div className={`studio-page studio-shell${customizeOpen ? ' studio-shell--drawer' : ''}${onAir ? ' studio-shell--live' : ''}`}>
      <div className="studio-topbar" role="toolbar" aria-label="Studio controls">
        <h1 className="studio-brand">
          <img src="/logo-256.png" alt="" className="brand-logo" />
          <span className="ui-sr-only">StreamBird studio host</span>
          <span className="studio-title">{stream.title}</span>
        </h1>
        {onAir && (
          <span className="studio-live-pill">
            <span className="studio-live-dot" aria-hidden="true" /> {recordOnly ? 'Recording' : 'On air'}
          </span>
        )}
        <DocsLink page="host-studio" className="studio-docs-link">Studio guide</DocsLink>
        <a href={docsUrl()} target="_blank" rel="noopener noreferrer" className="studio-docs-link studio-help-link" aria-label="Help (opens the StreamBird docs)" data-testid="studio-help">
          <CircleHelp size={14} aria-hidden="true" /> Help
        </a>
        <span className="studio-topbar-spacer" />
        {inviteControls}
        {selectControls}
        {isPhone && (
          <div className="studio-topbar-group studio-topbar-extras">
            {layoutToggle}
            {!recordOnly && recordControl}
            {devicesControl}
          </div>
        )}
        <button
          type="button"
          className={`tb-btn studio-customize-chip${customizeOpen ? ' tb-btn--on' : ''}`}
          aria-label="Customize"
          aria-expanded={customizeOpen}
          aria-controls="studio-side-panels"
          title="People, look, banners, scenes, ads, widgets, comments and notes"
          onClick={() => setCustomizeOpen((o) => !o)}
        >
          <SlidersHorizontal size={16} aria-hidden="true" /> <span>Customize</span>
        </button>
      </div>

      {stream?.status === 'scheduled' && (
        <div className="panel studio-resume-banner" role="status">
          <span>
            This stream is scheduled
            {stream.scheduledAt ? ` for ${formatWhen(stream.scheduledAt, stream.timezone ?? 'UTC')}` : ''}. You can let guests join now (camera optional);
            start the stream when you are ready to go on air.
          </span>
          <button type="button" className="icon-btn icon-btn--accent" disabled={startingScheduled} onClick={() => void actions.startScheduledStream()}>
            {startingScheduled && <BirdBusy />} Start stream
          </button>
        </div>
      )}

      {stream.status === 'live' && !isLive && !resumeAttempted && stream.whipUrl && (
        <div className="panel studio-preview-banner" role="status" data-testid="preview-banner">
          <Radio size={18} className="studio-preview-icon" aria-hidden="true" />
          <span>
            <strong>You’re in preview, not live yet.</strong> Press <strong>Go live</strong> in the bar below to start streaming to {goLiveNames(destinations, connectionById)}.
          </span>
          <button type="button" className="link-button link-button--inline" onClick={() => setTourOpen(true)}>
            Show me around
          </button>
        </div>
      )}

      {stream.status === 'live' && recordOnly && !onAir && !streamEnded && (
        <div className="panel studio-preview-banner" role="status" data-testid="record-only-banner">
          <Circle size={18} className="studio-preview-icon" aria-hidden="true" />
          <span>
            <strong>Record only: nothing is published.</strong> Press <strong>Record</strong> in the bar below when you are ready. The file is saved on this computer.
          </span>
        </div>
      )}

      {thumbnailNotice.length > 0 && (
        <div className="panel studio-preview-banner" role="status" data-testid="thumbnail-notice">
          <span>
            <strong>Thumbnail not applied.</strong> {thumbnailNotice.join(' ')}
          </span>
          <button
            type="button"
            className="link-button link-button--inline"
            onClick={() => {
              if (streamId) clearThumbnailNotice(streamId);
              setThumbnailNotice([]);
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {(offer || offerNote) && (
        <div className="panel studio-preview-banner studio-preset-offer" role="status" data-testid="save-preset-offer">
          {offer ? (
            <>
              <span>
                <strong>Save as preset.</strong> Keep these settings to go live in one tap next time.
              </span>
              <input
                type="text"
                aria-label="Preset name"
                value={offerName}
                maxLength={80}
                placeholder="Name this preset"
                onChange={(e) => setOfferName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveOffer();
                }}
              />
              <button type="button" className="icon-btn icon-btn--small" disabled={offerBusy} onClick={() => void saveOffer()}>
                {offerBusy ? <BirdBusy overlay={false} /> : <Save size={14} />} Save preset
              </button>
              <button type="button" className="link-button link-button--inline" onClick={() => { setOffer(null); setOfferNote(null); }}>
                Not now
              </button>
              {offerNote && <span className="error" role="alert">{offerNote}</span>}
            </>
          ) : (
            <>
              <span>{offerNote}</span>
              <button type="button" className="link-button link-button--inline" onClick={() => setOfferNote(null)}>
                Dismiss
              </button>
            </>
          )}
        </div>
      )}

      {isLive && sendQuality && (
        <div
          className={`studio-send-quality${sendQuality.state === 'limited' ? ' studio-send-quality--limited' : ''}`}
          data-testid="send-quality"
          data-state={sendQuality.state}
          role={sendQuality.state === 'limited' ? 'status' : undefined}
        >
          <Gauge size={14} aria-hidden="true" />
          <span>{sendQuality.summary}</span>
          {sendQuality.message && <span className="studio-send-quality-msg">{sendQuality.message}</span>}
        </div>
      )}

      {goLiveNotice && isLive && (
        <div className="panel studio-golive-notice" role="status" data-testid="golive-notice">
          <Radio size={18} className="studio-golive-notice-icon" aria-hidden="true" />
          <span>
            <strong>You’re live.</strong> {goLiveNames(destinations, connectionById)} can take about 5–10 seconds to start showing your stream. Keep this tab open.
          </span>
          <button type="button" className="icon-btn icon-btn--small" aria-label="Dismiss this notice" onClick={actions.dismissGoLiveNotice}>
            <X size={14} />
          </button>
          <span className="studio-golive-progress" aria-hidden="true" />
        </div>
      )}

      {/* Record only has no viewers and no slate to resume: only the blocked-audio warning applies, as soon as the studio is open. */}
      {(recordOnly ? audioBlocked : (resumeAttempted && !isLive) || (isLive && audioBlocked)) && (
        <div className="panel studio-resume-banner" role="status" data-testid={recordOnly ? 'record-audio-blocked' : undefined}>
          <span>
            {recordOnly
              ? 'Your browser is blocking audio — a recording would have no sound yet.'
              : isLive
                ? 'Your browser is blocking audio — viewers can’t hear you yet.'
                : 'Your stream is still live, and viewers are seeing a “technical difficulties” screen. Resume to get back on air.'}
          </span>
          <button type="button" className="icon-btn icon-btn--accent" onClick={() => void actions.resumeLive()}>
            {recordOnly || isLive ? 'Enable audio' : 'Resume stream'}
          </button>
        </div>
      )}

      <div className="studio-main" style={{ '--studio-top': `${topbarOffset}px` } as CSSProperties}>
        <div className="studio-main-video">
          <div className="studio-video-wrap">
            <div className="studio-stage">
              <canvas
                ref={canvasRef}
                width={canvasSize.width}
                height={canvasSize.height}
                className={`studio-canvas${orientation === 'portrait' ? ' studio-canvas--portrait' : ''}`}
              />
              <StageBadges
                isLive={onAir}
                liveSince={liveSince}
                viewers={recordOnly ? null : totalViewers(destinations)}
                recordOnly={recordOnly}
                sent={sendQuality ? { width: sendQuality.width, height: sendQuality.height } : null}
                canvas={canvasSize}
                limited={sendQuality?.state === 'limited'}
              />
            </div>
          </div>

          <p className="docs-hint studio-layout-note">
            {LAYOUT_BY_ID[layoutMode].description}
            {screenSharing && !LAYOUT_BY_ID[layoutMode].hasSlide && layoutMode !== 'grid' && layoutMode !== 'spotlight' &&
              ' Your screen share only shows in layouts with a slide area (or Grid and Spotlight).'}
            {orientation === 'portrait' && ' Vertical stream: a landscape webcam is cropped to the middle of the frame, so keep yourself centred (a phone camera held upright fills it).'}
            {onStageCount > LAYOUT_BY_ID[layoutMode].maxPeople &&
              ` This layout has room for ${LAYOUT_BY_ID[layoutMode].maxPeople} ${LAYOUT_BY_ID[layoutMode].maxPeople === 1 ? 'person' : 'people'}; the others stay in the audio mix but are not drawn.`}
          </p>

        </div>

        <aside id="studio-side-panels" className={`studio-side panel${customizeOpen ? ' studio-side--open' : ''}`} aria-label="Studio panels">
          <div className="studio-side-head">
            <h2>Customize</h2>
            <button type="button" className="studio-side-close" aria-label="Close customize" onClick={() => setCustomizeOpen(false)}>
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <div className="studio-tabs" role="tablist" aria-label="Studio panels" onKeyDown={onSideTabKey}>
            {SIDE_TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={`studio-tab-${t.id}`}
                aria-selected={sideTab === t.id}
                aria-controls={`studio-panel-${t.id}`}
                tabIndex={sideTab === t.id ? 0 : -1}
                className={`studio-tab${sideTab === t.id ? ' active' : ''}`}
                onClick={() => chooseSideTab(t.id)}
              >
                <t.icon size={15} aria-hidden="true" /> {t.label}
                {t.id === 'people' && participants.length > 0 && <span className="studio-tab-count">{participants.length}</span>}
                {t.id === 'ads' && adsOffCount > 0 && (
                  <span className="studio-tab-dot" data-testid="ads-off-badge" role="img" aria-label={`${adsOffCount} ${adsOffCount === 1 ? 'ad is' : 'ads are'} switched off`} title="An ad is switched off" />
                )}
              </button>
            ))}
          </div>
          <div role="tabpanel" id="studio-panel-people" aria-labelledby="studio-tab-people" hidden={sideTab !== 'people'}>
                  <div className="panel studio-people-invite">
                    <button type="button" className="icon-btn icon-btn--accent" onClick={createInvite} data-testid="people-copy-invite">
                      <Copy size={14} /> Copy invite link
                    </button>
                    <p className="field-hint">Guests join with the link, no download. {requireInvitePassword && savedInvitePassword ? 'The password you saved is asked for.' : 'Set a password with the lock in the top bar.'}</p>
                  </div>
                  <div className="panel">
                    <label className="studio-section-label">Participants</label>
                    <div className="participant-list">
                      {participants.map((p) => (
                        <div key={p.id} className="participant-item">
                        <div className="participant-row">
                          <span className="participant-row-name"><NameBadge name={p.displayName} /><span>{p.displayName}</span></span>
                          {!p.isScreenShare && (
                            <span className={`badge${p.onStage ? '' : ' badge-warning'}`}>{p.onStage ? 'On stage' : 'Backstage'}</span>
                          )}
                          {p.pinned && <span className="badge badge-accent">Pinned</span>}
                          {p.chroma.enabled && canChromaKey && <span className="badge badge-accent">Background removed</span>}
                          {(!p.isScreenShare || p.hasAudio) && (
                            <>
                              {p.audioEnabled === false && <MicOff size={14} className="participant-row-muted-icon" />}
                              <button type="button" className="icon-btn icon-btn--small" onClick={() => actions.toggleParticipantAudio(p.id)}>
                                {p.audioEnabled === false ? <MicOff size={14} /> : <Mic size={14} />}
                                {p.audioEnabled === false ? 'Unmute' : 'Mute'}
                              </button>
                            </>
                          )}
                          {!p.isScreenShare && (
                            <button type="button" className="icon-btn icon-btn--small" onClick={() => actions.toggleParticipantVideo(p.id)}>
                              {p.videoEnabled === false ? <VideoOff size={14} /> : <Video size={14} />}
                              {p.videoEnabled === false ? 'Enable camera' : 'Disable camera'}
                            </button>
                          )}
                          {!p.isScreenShare && (
                            <button
                              type="button"
                              className={`icon-btn icon-btn--small${p.chroma.enabled ? ' icon-btn--accent' : ''}`}
                              aria-expanded={chromaOpenId === p.id}
                              aria-label={canChromaKey ? `Background for ${p.displayName}` : `Background for ${p.displayName} (Pro plan)`}
                              title={canChromaKey ? 'Remove the background behind this person' : 'Removing the background is on the Pro plan'}
                              onClick={() => (canChromaKey ? setChromaOpenId(chromaOpenId === p.id ? null : p.id) : navigate('/billing'))}
                            >
                              {canChromaKey ? <Layers size={14} /> : <Lock size={14} />} Background{canChromaKey ? '' : ' · Pro'}
                            </button>
                          )}
                          <button
                            type="button"
                            className={`icon-btn icon-btn--small${p.pinned ? ' icon-btn--accent' : ''}`}
                            onClick={() => actions.togglePin(p.id)}
                          >
                            {p.pinned ? <PinOff size={14} /> : <Pin size={14} />} {p.pinned ? 'Unpin' : 'Pin to spotlight'}
                          </button>
                          {!p.isScreenShare && (
                            <>
                              <button
                                type="button"
                                className={`icon-btn icon-btn--small${p.onStage ? '' : ' icon-btn--accent'}`}
                                onClick={() => actions.toggleOnStage(p.id)}
                              >
                                {p.onStage ? <EyeOff size={14} /> : <Eye size={14} />} {p.onStage ? 'Send backstage' : 'Bring on stage'}
                              </button>
                            </>
                          )}
                          {p.isScreenShare ? (
                            <button type="button" className="icon-btn icon-btn--small icon-btn--danger" onClick={() => actions.stopScreenShare()}>
                              <MonitorOff size={14} /> Stop sharing
                            </button>
                          ) : (
                            !p.isLocal && (
                              <button
                                type="button"
                                className="icon-btn icon-btn--small icon-btn--danger"
                                onClick={() => {
                                  void confirm({
                                    title: `Remove ${p.displayName}?`,
                                    body: 'They are disconnected from the studio. They can rejoin with their link.',
                                    confirmLabel: 'Remove guest',
                                    destructive: true,
                                  }).then((ok) => {
                                    if (ok) actions.dropParticipant(p.id);
                                  });
                                }}
                              >
                                <UserX size={14} /> Remove
                              </button>
                            )
                          )}
                        </div>
                        {canChromaKey && !p.isScreenShare && chromaOpenId === p.id && (
                          <ChromaPanel
                            person={p}
                            onChange={(patch) => actions.setChroma(p.id, patch)}
                            onBackground={(file) => void actions.setChromaBackground(p.id, file)}
                            cutout={{ state: cutoutState, error: cutoutError }}
                            getMask={() => actions.getChromaMask(p.id)}
                            onOpen={(open) => actions.setChromaPreview(p.id, open)}
                          />
                        )}
                        </div>
                      ))}
                    </div>
                  </div>

          </div>
          <div role="tabpanel" id="studio-panel-look" aria-labelledby="studio-tab-look" hidden={sideTab !== 'look'}>
                  <div className="panel studio-picture-priority">
                    <label className="studio-section-label" id="picturePriorityLabel">
                      <Gauge size={14} /> Picture priority
                    </label>
                    <div className="segmented" role="group" aria-labelledby="picturePriorityLabel">
                      <button type="button" className={picturePriority === 'maintain-resolution' ? 'active' : ''} aria-pressed={picturePriority === 'maintain-resolution'} onClick={() => actions.setPicturePriority('maintain-resolution')}>
                        Sharper picture
                      </button>
                      <button type="button" className={picturePriority === 'balanced' ? 'active' : ''} aria-pressed={picturePriority === 'balanced'} onClick={() => actions.setPicturePriority('balanced')}>
                        Smoother motion
                      </button>
                    </div>
                    <p className="studio-popover-note">When your connection or computer is short on capacity, keep the picture sharp or keep the motion smooth.</p>
                  </div>
                  {(brandKits.length > 0 || canBrandLibrary) && (
                    <div className="panel studio-brandkit">
                      <label className="studio-section-label" htmlFor="brandKitSelect">
                        <Palette size={14} /> Brand kit
                      </label>
                      {brandKits.length > 0 ? (
                        <>
                          <select
                            id="brandKitSelect"
                            value={activeKitId ?? ''}
                            onChange={(e) => void actions.applyBrandKit(brandKits.find((k) => k.id === e.target.value) ?? null)}
                          >
                            <option value="">Manual (no kit)</option>
                            {brandKits.map((k) => (
                              <option key={k.id} value={k.id}>
                                {k.name}
                                {k.isDefault ? ' (default)' : ''}
                              </option>
                            ))}
                          </select>
                          <p className="docs-hint">
                            Applies your saved logo, wallpaper and lower-third look in one go. <Link to="/brand">Manage brand kits</Link>
                          </p>
                        </>
                      ) : (
                        <p className="docs-hint">
                          Save your logo and wallpaper once as a brand kit and apply it here in one tap. <Link to="/brand">Create a brand kit</Link>
                        </p>
                      )}
                    </div>
                  )}
                  <div className="panel">
                    <label className="studio-section-label" htmlFor="wallpaperInput">
                      <ImagePlus size={14} /> Wallpaper
                    </label>
                    <p className="docs-hint">
                      Best: an image of exactly <strong>{canvasSize.width}x{canvasSize.height}</strong> ({aspectLabel(canvasSize.width, canvasSize.height)}, for the selected quality). Any other image is
                      cropped to fit, and you choose what stays. It shows behind the tiles in every layout; the canvas style still sets the ticker and tile colours.
                    </p>
                    <input
                      id="wallpaperInput"
                      type="file"
                      accept="image/*"
                      disabled={wallpaperBusy}
                      onChange={(e) => {
                        const file = e.target.files?.[0] ?? null;
                        e.target.value = '';
                        if (file) void runWallpaper(file, () => actions.setWallpaperFile(file));
                      }}
                    />
                    {wallpaperLoading && <UploadLoader fileName={wallpaperLoading.fileName} progress={wallpaperLoading.progress} />}
                    {wallpaper && (
                      <>
                        <p className="docs-hint" data-testid="wallpaper-fit">
                          <strong>{wallpaper.name}</strong>: {describeWallpaperFit(wallpaper.width, wallpaper.height, canvasSize.width, canvasSize.height).message}
                        </p>
                        <label htmlFor="wallpaperFocusX">Crop position, left to right: {wallpaperFocus.x}%</label>
                        <input
                          id="wallpaperFocusX"
                          type="range"
                          min={WALLPAPER_RANGES.focus.min}
                          max={WALLPAPER_RANGES.focus.max}
                          value={wallpaperFocus.x}
                          onChange={(e) => actions.setWallpaperFocus(parseInt(e.target.value, 10), wallpaperFocus.y)}
                        />
                        <label htmlFor="wallpaperFocusY">Crop position, top to bottom: {wallpaperFocus.y}%</label>
                        <input
                          id="wallpaperFocusY"
                          type="range"
                          min={WALLPAPER_RANGES.focus.min}
                          max={WALLPAPER_RANGES.focus.max}
                          value={wallpaperFocus.y}
                          onChange={(e) => actions.setWallpaperFocus(wallpaperFocus.x, parseInt(e.target.value, 10))}
                        />
                        <label htmlFor="wallpaperDim">Darken: {wallpaperDim}%</label>
                        <input
                          id="wallpaperDim"
                          type="range"
                          min={WALLPAPER_RANGES.dim.min}
                          max={WALLPAPER_RANGES.dim.max}
                          value={wallpaperDim}
                          onChange={(e) => actions.setWallpaperDim(parseInt(e.target.value, 10))}
                        />
                        <button type="button" className="icon-btn icon-btn--small icon-btn--danger" onClick={actions.clearWallpaper}>
                          <Trash2 size={14} /> Remove wallpaper
                        </button>
                      </>
                    )}
                  </div>

                  <div className="panel">
                    <label className="studio-section-label" htmlFor="logoInput">
                      <ImageIcon size={14} /> Logo
                    </label>
                    <input id="logoInput" type="file" accept="image/*" onChange={(e) => actions.setLogoFile(e.target.files?.[0] ?? null)} />
                    {animatedNotice(logoStill) && (
                      <p className="field-hint" role="status" data-testid="logo-still-notice">
                        {animatedNotice(logoStill)}
                      </p>
                    )}

                    <label id="logoPositionLabel">Logo position</label>
                    <div className="segmented" role="group" aria-labelledby="logoPositionLabel">
                      <button type="button" className={branding.logoPosition === 'left' ? 'active' : ''} aria-pressed={branding.logoPosition === 'left'} onClick={() => actions.setLogoPosition('left')}>
                        Top left
                      </button>
                      <button type="button" className={branding.logoPosition === 'right' ? 'active' : ''} aria-pressed={branding.logoPosition === 'right'} onClick={() => actions.setLogoPosition('right')}>
                        Top right
                      </button>
                    </div>

                    <label htmlFor="logoSizeInput">Logo size: {branding.logoSize}px</label>
                    <input
                      id="logoSizeInput"
                      type="range"
                      min={BRANDING_RANGES.logoSize.min}
                      max={BRANDING_RANGES.logoSize.max}
                      value={branding.logoSize}
                      onChange={(e) => actions.setLogoSize(parseInt(e.target.value, 10))}
                    />

                    <label htmlFor="newsInput">News ticker text (shown at the bottom)</label>
                    <input
                      id="newsInput"
                      type="text"
                      placeholder="Breaking: ..."
                      value={branding.newsText}
                      onChange={(e) => actions.setNewsText(e.target.value)}
                    />

                    <label htmlFor="nameFontSizeInput">Name label size: {branding.nameFontSize}px</label>
                    <input
                      id="nameFontSizeInput"
                      type="range"
                      min={BRANDING_RANGES.nameFontSize.min}
                      max={BRANDING_RANGES.nameFontSize.max}
                      value={branding.nameFontSize}
                      onChange={(e) => actions.setNameFontSize(parseInt(e.target.value, 10))}
                    />

                    <label htmlFor="newsFontSizeInput">News ticker text size: {branding.newsFontSize}px</label>
                    <input
                      id="newsFontSizeInput"
                      type="range"
                      min={BRANDING_RANGES.newsFontSize.min}
                      max={BRANDING_RANGES.newsFontSize.max}
                      value={branding.newsFontSize}
                      onChange={(e) => actions.setNewsFontSize(parseInt(e.target.value, 10))}
                    />
                  </div>

                  <div className="panel studio-clock" data-testid="studio-clock">
                    <label className="studio-section-label">
                      <Clock size={14} /> Date and time
                    </label>
                    {(() => {
                      const fromKit = clockKitId ? brandKits.find((k) => k.id === clockKitId) ?? null : null;
                      const activeKit = brandKits.find((k) => k.id === activeKitId) ?? null;
                      return (
                        <>
                          {fromKit ? (
                            <p className="docs-hint" data-testid="clock-source">
                              From brand kit <strong>{fromKit.name}</strong>. Change anything below to set it for this stream only.
                            </p>
                          ) : (
                            <p className="docs-hint" data-testid="clock-source">
                              Set for this stream.
                            </p>
                          )}
                          <ClockFields value={clock} onChange={actions.setClock} idPrefix="studioClock" variant="studio" />
                          {fromKit && clock.enabled && (
                            <button type="button" className="icon-btn icon-btn--small" data-testid="clock-off-for-stream" onClick={() => actions.setClock({ enabled: false })}>
                              Switch off for this stream
                            </button>
                          )}
                          {!fromKit && activeKit && (
                            <button type="button" className="icon-btn icon-btn--small" data-testid="clock-reset-kit" onClick={() => actions.applyKitClock(activeKit)}>
                              Use the settings of "{activeKit.name}" again
                            </button>
                          )}
                        </>
                      );
                    })()}
                    <p className="docs-hint">Drawn on the picture, so viewers and the recording see it. It steps clear of the logo and the news ticker.</p>
                  </div>

          </div>
          <div role="tabpanel" id="studio-panel-titles" aria-labelledby="studio-tab-titles" hidden={sideTab !== 'titles'}>
                  <div className="panel studio-headline" data-testid="studio-headline">
                    <label className="studio-section-label" htmlFor="headlineInput">
                      <TextCursorInput size={14} /> Headline
                    </label>
                    <input
                      id="headlineInput"
                      type="text"
                      maxLength={HEADLINE_MAX_LENGTH}
                      placeholder="Should the new law be repealed?"
                      value={headline}
                      onChange={(e) => actions.setHeadline(e.target.value)}
                    />
                    <p className="field-hint studio-hint-row">
                      <span>
                        {layoutMode === 'news-debate'
                          ? 'Shown in the bar across the top. Empty hides the bar.'
                          : 'Shown in the top bar of the TV news debate layout. Empty hides the bar.'}
                      </span>
                      <span className="studio-counter" data-testid="headline-counter">
                        {headline.length} / {HEADLINE_MAX_LENGTH}
                      </span>
                    </p>
                  </div>
                  <LowerThirdPanel allowed={canLowerThird} settings={lowerThird} live={lowerThirdLive} presets={lowerThirdPresets} actions={actions} />

          </div>
          <div role="tabpanel" id="studio-panel-scenes" aria-labelledby="studio-tab-scenes" hidden={sideTab !== 'scenes'}>
                  <div className="panel">
                    <label className="studio-section-label">
                      <Clapperboard size={14} /> Scenes
                    </label>
                    <div className="studio-toolbar">
                      <button
                        type="button"
                        className="icon-btn icon-btn--small"
                        onClick={() => {
                          const name = window.prompt('Name this scene:');
                          if (name && name.trim()) actions.saveScene(name);
                        }}
                      >
                        <Save size={14} /> Save current as scene
                      </button>
                      {scenes.map((scene) => (
                        <button
                          key={scene.name}
                          type="button"
                          className={`icon-btn icon-btn--small${scene.name === activeSceneName ? ' icon-btn--accent' : ''}`}
                          onClick={() => actions.applyScene(scene.name)}
                        >
                          <Clapperboard size={14} /> {scene.name}
                        </button>
                      ))}
                    </div>
                  </div>
          </div>
          <div role="tabpanel" id="studio-panel-ads" aria-labelledby="studio-tab-ads" hidden={sideTab !== 'ads'}>
            <AdsPanel plan={adsPlan} ads={ads} kit={brandKits.find((k) => k.id === activeKitId) ?? null} orientation={orientation} shrink={adsShrink} actions={actions} />
          </div>
          <div role="tabpanel" id="studio-panel-widgets" aria-labelledby="studio-tab-widgets" hidden={sideTab !== 'widgets'}>
            <QrPanel qr={qr} shown={qrShown} defaultUrl={defaultQrUrl} onChange={actions.setQr} onShown={actions.setQrShown} />
          </div>
          <div role="tabpanel" id="studio-panel-comments" aria-labelledby="studio-tab-comments" hidden={sideTab !== 'comments'}>
            <CommentsPanel
              streamId={stream.id}
              isLive={isLive}
              active={sideTab === 'comments' && customizeOpen}
              canShow={canLowerThird}
              onShow={(author, text) => {
                actions.setLowerThird({ title: author, subtitle: text });
                actions.showLowerThird();
              }}
            />
          </div>
          <div role="tabpanel" id="studio-panel-notes" aria-labelledby="studio-tab-notes" hidden={sideTab !== 'notes'}>
            <NotesPanel streamId={stream.id} />
          </div>
        </aside>

        <div className="studio-main-below">
          <SlideControls
            slides={slides}
            slideIndex={slideIndex}
            layoutHasSlide={LAYOUT_BY_ID[layoutMode].hasSlide}
            screenSharing={screenSharing}
            maxSlides={MAX_SLIDES}
            onAdd={(files) => void actions.addSlides(files)}
            onPrev={actions.prevSlide}
            onNext={actions.nextSlide}
            onGoto={actions.gotoSlide}
            onClear={actions.clearSlides}
            onUseSlideLayout={() => actions.setLayout((LAYOUTS.find((l) => l.hasSlide) ?? LAYOUTS[0]).id as LayoutMode)}
          />

          {(status || inviteMessage || (failedDestinations.length > 0 && !failureWarnDismissed)) && (
            <div className="studio-status-toast">
              {status && (
                <p className={`status${status.isError ? ' error' : status.warn ? ' warn' : ''}`} role={status.warn ? 'status' : undefined} data-testid={status.warn ? 'studio-status-warn' : undefined}>
                  {isInProgress(status.text) && <BirdBusy overlay={!!status.busy} />}
                  {status.text}
                  {!isInProgress(status.text) && (
                    <button type="button" className="status-close" aria-label="Dismiss message" onClick={dismissStatus}>
                      ×
                    </button>
                  )}
                </p>
              )}
              {status?.failures && <DestinationFailures items={status.failures} />}
              {failedDestinations.length > 0 && !failureWarnDismissed && !ending && (
                <DestinationFailures
                  tone="warn"
                  title={`${failedDestinations.length === 1 ? 'One destination' : 'Some destinations'} could not be set up, so your stream is not going there:`}
                  items={failedDestinations}
                  onDismiss={() => setFailureWarnDismissed(true)}
                />
              )}
              {inviteMessage && <p className={`status${inviteMessage.isError ? ' error' : ''}`}>{inviteMessage.text}</p>}
            </div>
          )}

          {destinations.length > 0 && (
            <div className="panel">
              <label className="studio-section-label">
                <Radio size={14} /> Destinations
              </label>
              <div className="connection-list">
                {destinations.map((d) => {
                  const connection = connectionById.get(d.platformConnectionId);
                  return (
                    <div key={d.id} className="destination-detail-row">
                      <div className="destination-detail-main">
                        {connection && <PlatformBadge platform={connection.platform} />}
                        {connection && <span className="connection-label">{connection.label}</span>}
                        <span className={`status-dot status-${d.status}`} />
                        <span>{d.status}</span>
                        {d.platformStatus && <span className="empty-state">platform reports: {d.platformStatus}</span>}
                        {d.viewerCount !== null && <span className="empty-state">{d.viewerCount} viewers</span>}
                      </div>
                      <div className="destination-detail-actions">
                        {d.watchUrl && (
                          <>
                            <a href={d.watchUrl} target="_blank" rel="noopener noreferrer" className="icon-btn icon-btn--small">
                              <ExternalLink size={14} /> Watch
                            </a>
                            <button
                              type="button"
                              className="icon-btn icon-btn--small"
                              onClick={() => void copyWatchUrl(d.id, d.watchUrl!)}
                            >
                              <Copy size={14} /> {copiedDestinationId === d.id ? 'Copied!' : 'Copy link'}
                            </button>
                          </>
                        )}
                      </div>
                      {d.errorMessage && <p className="error">{d.errorMessage}</p>}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

        </div>
      </div>
      <div className="studio-dock" role="toolbar" aria-label="Live controls">
        <button
          type="button"
          className={`dock-btn${localMuted ? ' dock-btn--off' : ''}`}
          aria-label={localMuted ? 'Microphone off' : 'Microphone on'}
          aria-pressed={!localMuted}
          title={cameraStarted ? (localMuted ? 'Your microphone is muted. Press to unmute.' : 'Mute your microphone') : 'Start your camera first. It turns the microphone on too.'}
          disabled={!cameraStarted}
          onClick={() => actions.toggleParticipantAudio('local')}
        >
          {localMuted ? <MicOff size={20} /> : <Mic size={20} />} <span className="dock-label">Mic</span>
        </button>
        <button
          type="button"
          className="dock-btn"
          data-tour="camera"
          aria-label={cameraStarted ? 'Camera on' : 'Start my camera'}
          title={cameraStarted ? 'Camera is on' : 'Start my camera'}
          onClick={() => void actions.startCamera()}
          disabled={cameraStarting || cameraStarted}
        >
          <Camera size={20} /> <span className="dock-label">{cameraStarted ? 'Camera on' : 'Camera'}</span>
        </button>
        {!isPhone && devicesControl}
        <button
          type="button"
          className={`dock-btn${screenSharing ? ' dock-btn--on' : ''}`}
          aria-label={screenSharing ? 'Stop sharing' : 'Share screen'}
          title={screenSharing ? 'Stop sharing your screen' : 'Share your screen'}
          onClick={() => (screenSharing ? actions.stopScreenShare() : void actions.startScreenShare())}
        >
          {screenSharing ? <MonitorOff size={20} /> : <MonitorUp size={20} />} <span className="dock-label">{screenSharing ? 'Stop' : 'Share'}</span>
        </button>
        {!isPhone && !recordOnly && recordControl}
        {!isPhone && layoutToggle}
        <button
          type="button"
          className={`dock-btn dock-customize${customizeOpen ? ' dock-btn--on' : ''}`}
          aria-label="Customize"
          aria-expanded={customizeOpen}
          aria-controls="studio-side-panels"
          title="People, look, banners, scenes, ads, widgets, comments and notes"
          onClick={() => setCustomizeOpen((o) => !o)}
        >
          <SlidersHorizontal size={20} /> <span className="dock-label">Customize</span>
        </button>
        {recordOnly ? (
          // Record only: the big button is the recorder itself (no publish URL exists), and it can be stopped and started again for another file.
          <button
            type="button"
            data-tour="golive"
            className={`go-live-button go-live-button--dock${onAir ? ' go-live-button--live' : ' go-live-button--hint'}`}
            aria-label={onAir ? 'Stop recording' : 'Start recording'}
            title={onAir ? 'Stop and save the recording' : 'Start recording to this computer'}
            onClick={() => void (onAir ? actions.stopRecording() : actions.startRecording())}
            disabled={ending}
          >
            {onAir ? <Square size={16} /> : <Circle size={16} />} {onAir ? 'Stop' : 'Record'}
          </button>
        ) : (
          <button
            type="button"
            data-tour="golive"
            className={`go-live-button go-live-button--dock${isLive ? ' go-live-button--live' : ' go-live-button--hint'}`}
            onClick={() => void actions.goLive()}
            disabled={!stream.whipUrl || isLive}
          >
            <Radio size={18} /> {isLive ? 'Live' : 'Go live'}
          </button>
        )}
        <button
          type="button"
          className="dock-btn dock-btn--end"
          aria-label="End stream"
          title="End the stream for everyone"
          onClick={() => {
            void confirm({
              title: recordOnly ? 'End the recording session?' : 'End the stream for everyone?',
              body: recordOnly
                ? 'Any recording in progress is finished and saved, and your guests are disconnected. This cannot be undone.'
                : 'The broadcast stops on every destination and viewers see it end. This cannot be undone.',
              confirmLabel: 'End stream',
              cancelLabel: recordOnly ? 'Keep recording' : 'Keep streaming',
              destructive: true,
            }).then((ok) => {
              if (ok) void actions.endStream();
            });
          }}
          disabled={ending}
        >
          <PhoneOff size={20} /> <span className="dock-label">End</span>
        </button>
      </div>
      {streamEnded && (
        <EndScreen
          recordOnly={recordOnly}
          recording={lastRecording}
          destinations={destinations.flatMap((d) => {
            const c = connectionById.get(d.platformConnectionId);
            return d.watchUrl && c ? [{ id: d.id, platform: c.platform, label: c.label, watchUrl: d.watchUrl }] : [];
          })}
        />
      )}
      <StudioTour open={tourOpen} platforms={goLiveNames(destinations, connectionById).replace(/^Your platforms$/, 'your platforms')} onClose={closeTour} />
    </div>
  );
}

/** Record the composited stream to the host's own computer. Pro only: other plans see it locked, with a nudge to upgrade. */
function RecordButton({ canRecord, since, onStart, onStop }: { canRecord: boolean; since: number | null; onStart: () => void; onStop: () => void }) {
  const navigate = useNavigate();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);

  if (since !== null) {
    return (
      <button type="button" className="tb-btn tb-btn--danger tb-btn--recording" aria-label="Stop recording" title="Stop and save the recording" onClick={onStop}>
        <Square size={16} /> <span className="tb-label">Stop {formatElapsed((now - since) / 1000)}</span>
      </button>
    );
  }
  if (!canRecord) {
    return (
      <button
        type="button"
        className="tb-btn"
        aria-label="Record to this computer (Pro plan)"
        title="Recording to your computer is on the Pro plan"
        onClick={() => navigate('/billing')}
      >
        <Lock size={16} /> <span className="tb-label">Record</span>
      </button>
    );
  }
  return (
    <button type="button" className="tb-btn" aria-label="Record to this computer" title="Save a recording of the stream on this computer" onClick={onStart}>
      <Circle size={16} className="tb-rec-dot" /> <span className="tb-label">Record</span>
    </button>
  );
}
