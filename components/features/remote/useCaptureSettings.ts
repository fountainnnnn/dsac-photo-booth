import { useCallback, useEffect, useState } from 'react';
import type { LookRamp, ImageFilters } from '@/types/editor';
import { DEFAULT_FILTERS, DEFAULT_RAMP } from '@/types/editor';
import { DEFAULT_EVENT_DETAILS } from '@/types/frame';
import { DEFAULT_CHROMA_KEY, type BgRemoval, type ChromaKeySettings } from '@/types/scene';

/**
 * Timer and image adjustments, which live in Settings rather than on the
 * capture screen. The kiosk reads them; the settings page writes them.
 *
 * A failed fetch falls back to the defaults instead of blocking capture —
 * losing the configured look is far better than losing the shutter.
 */

/**
 * The part of the camera's picture actually used, as fractions of the frame.
 *
 * Always 16:9, the camera's own shape, so cropping never changes the output
 * aspect and nothing downstream has to compensate. The whole frame is
 * `{ x: 0, y: 0, w: 1, h: 1 }`.
 */
export interface CameraCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const FULL_FRAME: CameraCrop = { x: 0, y: 0, w: 1, h: 1 };

/**
 * The same region in the camera's own coordinates.
 *
 * Everything an operator looks at is mirrored — the booth shows people their
 * reflection, and the crop editor mirrors its preview to match — so the region
 * is stored the way it was drawn, in mirrored space. Sampling the raw video
 * needs it flipped back, or a box dragged over the left of the preview
 * photographs the right of the room.
 */
export function unmirrorCrop(crop: CameraCrop): CameraCrop {
  return { ...crop, x: 1 - crop.x - crop.w };
}

export interface CaptureSettings {
  timerSecs: number;
  selectedFrameId: string;
  filters: ImageFilters;
  /**
   * How the Look is spread across the picture — evenly, or as a ramp that
   * starts at one edge and fades to the untouched camera. Kept beside
   * `filters` rather than inside it because a CSS filter string cannot
   * express a ramp — it is painted as a second layer at draw time.
   */
  lookRamp: LookRamp;
  /**
   * Which camera to shoot with, as a MediaDevices deviceId. Empty means the
   * browser's default — the built-in one on a laptop, which is rarely the
   * best camera present at an event.
   */
  cameraDeviceId: string;
  /** Printed on frames that do not bake their own caption. */
  eventName: string;
  /** `YYYY-MM-DD` printed on the photo. Empty means whatever day it is. */
  eventDate: string;
  /** Print the event name and date on photos. Off leaves the frame as drawn. */
  printCaption: boolean;
  /**
   * Two framings from one camera: the whole scene, or the region set below.
   * Kept as a flag rather than "crop === FULL_FRAME" so an operator can switch
   * back to the wide shot without losing the region they lined up earlier.
   */
  cropEnabled: boolean;
  crop: CameraCrop;
  /**
   * How far the finished photo is turned, in degrees — positive clockwise,
   * negative anticlockwise, as seen in the photo itself (which is always
   * mirrored, so this is defined in that same mirrored space rather than the
   * raw sensor's). Independent of the crop: it turns the picture that crop
   * already selected, about the photo window's own centre, rather than
   * touching the crop rectangle's geometry.
   */
  rotationDeg: number;
  /**
   * How long a photo is kept, in minutes, from the moment its QR code goes
   * up. Then the booth deletes it: the guest's link stops working, and the
   * photo leaves the gallery and the laptop for good. Open House keeps
   * nobody's picture after they have walked away; the DSAC booth's link and
   * gallery lifetimes, in hours and days, are not here on purpose.
   */
  photoMinutes: number;
  /**
   * How the room behind the guests is taken away: not at all, by keying out
   * a green screen, or by a model that finds the people. The guest then picks
   * what goes behind them on the capture screen.
   */
  bgRemoval: BgRemoval;
  /** Tuning for the green screen, used when `bgRemoval` is 'key'. */
  chromaKey: ChromaKeySettings;
  /**
   * Re-cut the people at the shutter with a matting model, for cleaner edges
   * than the live segmenter's. Only with `bgRemoval` 'segment'; costs about a
   * second per photo on a slow laptop.
   */
  edgeCleanup: boolean;
  /** When the empty green screen was captured; empty means never. */
  cleanPlateAt: string;
  /**
   * Let guests type a background for an image model to draw. Needs
   * OPENROUTER_API_KEY on the Environment tab; this switches it off without
   * deleting the key.
   */
  promptBackgrounds: boolean;
  /**
   * Let guests type an avatar for an image model to draw, pinned to their face
   * like the ready-made ones. The same key; this switches it off on its own.
   */
  promptAvatars: boolean;
  /**
   * Only the people at the front — the group having their photo taken — get
   * avatars and, with no green screen, are cut out; a queue behind them is
   * left alone. Judged by face size, so it needs the face tracker running.
   */
  focusFront: boolean;
  /**
   * With `focusFront`, the distance line in metres: anyone nearer the camera
   * is in the group, anyone further back is left out. Approximate metres,
   * judged by face size, and set at the venue by measuring (see `front.ts`).
   */
  frontLineM: number;
  /**
   * With `focusFront`, how many people are posing: at most this many, the
   * nearest, are in the photo, however many more stand inside the line.
   * 0 for no limit.
   */
  maxPeople: number;
  /**
   * The correction that makes face distances true metres for this camera, set
   * by calibrating at a measured distance in Settings. 1 until calibrated.
   */
  distanceScale: number;
  /**
   * Show how many frames a second the capture screen manages, beside the
   * stage. For judging a laptop before the doors open; guests see it too.
   */
  showFps: boolean;
  /**
   * Debug: a box round every face the tracker finds, on the Settings preview
   * only, coloured by whether it is in the group. For working out at the
   * venue why someone is or is not cut out; never on the guests' screen.
   */
  showFaceBoxes: boolean;
}

export const DEFAULT_CAPTURE_SETTINGS: CaptureSettings = {
  timerSecs: 3,
  // SPOH27 is Open House's launch frame; the doodle frame is the other built-in.
  selectedFrameId: 'spoh27',
  filters: DEFAULT_FILTERS,
  lookRamp: DEFAULT_RAMP,
  cameraDeviceId: '',
  eventName: DEFAULT_EVENT_DETAILS.eventName,
  eventDate: DEFAULT_EVENT_DETAILS.eventDate,
  printCaption: true,
  cropEnabled: false,
  crop: FULL_FRAME,
  rotationDeg: 0,
  photoMinutes: 10,
  // On at launch, so guests start in front of the SP campus.
  bgRemoval: 'segment',
  chromaKey: DEFAULT_CHROMA_KEY,
  edgeCleanup: false,
  cleanPlateAt: '',
  promptBackgrounds: true,
  promptAvatars: true,
  focusFront: true,
  frontLineM: 2,
  maxPeople: 0,
  distanceScale: 1,
  showFps: false,
  showFaceBoxes: false,
};

export function useCaptureSettings() {
  const [settings, setSettings] = useState<CaptureSettings>(DEFAULT_CAPTURE_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const res = await fetch('/api/settings/capture');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { settings: CaptureSettings };
      // A shallow spread is enough for settings saved before a field existed:
      // an absent `lookRamp` takes the default. Keys from the two retired
      // experiments are dropped, though a brightness-only ramp carries its
      // direction over — same gesture, wider effect.
      const { gradient: _retired, brightnessRamp, ...stored } =
        data.settings as CaptureSettings & { gradient?: unknown; brightnessRamp?: LookRamp };
      void _retired;
      setSettings({
        ...DEFAULT_CAPTURE_SETTINGS,
        ...(brightnessRamp ? { lookRamp: brightnessRamp } : null),
        ...stored,
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const save = useCallback(async (next: CaptureSettings) => {
    setSettings(next); // optimistic: the sliders must not lag the finger
    const res = await fetch('/api/settings/capture', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: next }),
    });
    if (!res.ok) throw new Error(`Could not save (HTTP ${res.status})`);
  }, []);

  return { settings, setSettings, save, reload, loading, error };
}
