import { useState, useEffect, useRef, useCallback } from 'react';
import {
  CameraDevice,
  CameraResolutionPreset,
  CameraCaptureMode,
  CAMERA_RESOLUTION_PRESETS,
  NATIVE_MAX_RESOLUTION,
  CameraHardwareCapabilities,
  CameraHardwareSettings,
  CameraImageAdjustments,
  DEFAULT_CAMERA_ADJUSTMENTS,
  SUPER_CLEAR_CAMERA_ADJUSTMENTS,
  CameraNumericRange
} from '../types';
import { calculateSharpnessScore, isImageBlurry, applySharpnessBoost, detectPillarboxCrop } from '../utils/imageQuality';
import { drawAuditWatermark, WatermarkOptions } from '../utils/watermark';

export interface CaptureOptions {
  quality?: number;
  watermark?: WatermarkOptions | null;
  checkBlur?: boolean;
  captureMode?: CameraCaptureMode;
  adjustments?: CameraImageAdjustments;
}

export interface CaptureResult {
  base64Data: string;
  sharpnessScore: number;
  isBlurry: boolean;
  capturedWidth?: number;
  capturedHeight?: number;
  usedStillPhoto?: boolean;
}

// Descending exact native sensor modes (16:9 Full HD 1920x1080 prioritized for Native Max)
const NATIVE_MAX_EXACT_MODES = [
  { label: '1080p-1920x1080', width: 1920, height: 1080, aspect: '16:9' },
  { label: '5.3mp-3072x1728', width: 3072, height: 1728, aspect: '16:9' },
  { label: '4k-3840x2160', width: 3840, height: 2160, aspect: '16:9' },
  { label: '8mp-3264x2448', width: 3264, height: 2448, aspect: '4:3' },
  { label: '5mp-2592x1944', width: 2592, height: 1944, aspect: '4:3' },
  { label: '4mp-2304x1728', width: 2304, height: 1728, aspect: '4:3' }
] as const;

function getExactFallbackModesForPreset(preset: string) {
  if (preset === 'max' || preset === '1080p') {
    return [
      { label: '1080p-1920x1080', width: NATIVE_MAX_RESOLUTION.width, height: NATIVE_MAX_RESOLUTION.height, aspect: '16:9' }
    ];
  }
  const found = CAMERA_RESOLUTION_PRESETS.find((p) => p.id === preset);
  if (!found) {
    return [
      { label: '1080p-1920x1080', width: NATIVE_MAX_RESOLUTION.width, height: NATIVE_MAX_RESOLUTION.height, aspect: '16:9' }
    ];
  }
  const targetPixels = found.width * found.height;
  // Walk requested preset first, then descending modes matching its aspect ratio, then remaining high-res modes
  const lowerModes = NATIVE_MAX_EXACT_MODES.filter((m) => {
    if (m.width === found.width && m.height === found.height) return false;
    return m.width * m.height <= targetPixels;
  });
  const sameAspect = lowerModes.filter((m) => m.aspect === found.aspect);
  const otherAspect = lowerModes.filter((m) => m.aspect !== found.aspect);
  return [
    { label: `${found.id}-${found.width}x${found.height}`, width: found.width, height: found.height, aspect: found.aspect },
    ...sameAspect,
    ...otherAspect
  ];
}

function getResolutionConstraints(
  preset: string,
  useExact: boolean = false
): { width: { ideal?: number; exact?: number }; height: { ideal?: number; exact?: number } } {
  if (preset === 'max') {
    // Native Max always locks to Full HD 1920x1080 (16:9)
    return useExact
      ? { width: { exact: NATIVE_MAX_RESOLUTION.width }, height: { exact: NATIVE_MAX_RESOLUTION.height } }
      : { width: { ideal: NATIVE_MAX_RESOLUTION.width }, height: { ideal: NATIVE_MAX_RESOLUTION.height } };
  }
  const found = CAMERA_RESOLUTION_PRESETS.find((p) => p.id === preset);
  if (found) {
    return useExact
      ? { width: { exact: found.width }, height: { exact: found.height } }
      : { width: { ideal: found.width }, height: { ideal: found.height } };
  }
  return useExact
    ? { width: { exact: NATIVE_MAX_RESOLUTION.width }, height: { exact: NATIVE_MAX_RESOLUTION.height } }
    : { width: { ideal: NATIVE_MAX_RESOLUTION.width }, height: { ideal: NATIVE_MAX_RESOLUTION.height } };
}

function extractNumericRange(cap: any): CameraNumericRange | undefined {
  if (!cap || typeof cap.min !== 'number' || typeof cap.max !== 'number') return undefined;
  return {
    min: cap.min,
    max: cap.max,
    step: typeof cap.step === 'number' && cap.step > 0 ? cap.step : 1
  };
}

function extractHardwareCapabilities(raw: any): CameraHardwareCapabilities {
  if (!raw || typeof raw !== 'object') return {};
  const caps: CameraHardwareCapabilities = {};
  const numericKeys: (keyof CameraHardwareCapabilities)[] = [
    'width',
    'height',
    'brightness',
    'contrast',
    'saturation',
    'sharpness',
    'zoom',
    'exposureTime',
    'exposureCompensation',
    'colorTemperature',
    'focusDistance'
  ];

  for (const key of numericKeys) {
    const range = extractNumericRange(raw[key]);
    if (range) {
      (caps as any)[key] = range;
    }
  }

  if (Array.isArray(raw.exposureMode) && raw.exposureMode.length > 0) {
    caps.exposureMode = raw.exposureMode;
  }
  if (Array.isArray(raw.focusMode) && raw.focusMode.length > 0) {
    caps.focusMode = raw.focusMode;
  }
  if (Array.isArray(raw.whiteBalanceMode) && raw.whiteBalanceMode.length > 0) {
    caps.whiteBalanceMode = raw.whiteBalanceMode;
  }

  return caps;
}

function extractHardwareSettings(raw: any): CameraHardwareSettings {
  if (!raw || typeof raw !== 'object') return {};
  return {
    brightness: typeof raw.brightness === 'number' ? raw.brightness : undefined,
    contrast: typeof raw.contrast === 'number' ? raw.contrast : undefined,
    saturation: typeof raw.saturation === 'number' ? raw.saturation : undefined,
    sharpness: typeof raw.sharpness === 'number' ? raw.sharpness : undefined,
    zoom: typeof raw.zoom === 'number' ? raw.zoom : undefined,
    exposureTime: typeof raw.exposureTime === 'number' ? raw.exposureTime : undefined,
    exposureCompensation: typeof raw.exposureCompensation === 'number' ? raw.exposureCompensation : undefined,
    colorTemperature: typeof raw.colorTemperature === 'number' ? raw.colorTemperature : undefined,
    focusDistance: typeof raw.focusDistance === 'number' ? raw.focusDistance : undefined,
    exposureMode: typeof raw.exposureMode === 'string' ? raw.exposureMode : undefined,
    focusMode: typeof raw.focusMode === 'string' ? raw.focusMode : undefined,
    whiteBalanceMode: typeof raw.whiteBalanceMode === 'string' ? raw.whiteBalanceMode : undefined
  };
}

export function useCamera() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const activeRequestId = useRef<number>(0);
  const isStartingCameraRef = useRef<boolean>(false);
  const skipNextSelectedEffectRef = useRef<boolean>(false);
  const failedMaxUpgradeDevicesRef = useRef<Set<string>>(new Set());

  const [devices, setDevices] = useState<CameraDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => {
    return localStorage.getItem('journal_active_camera_id') || '';
  });
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [resolution, setResolution] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [photoMaxResolution, setPhotoMaxResolution] = useState<{ width: number; height: number } | null>(null);
  const [lastCaptureInfo, setLastCaptureInfo] = useState<{ width: number; height: number; usedStillPhoto: boolean } | null>(null);

  // Camera Quality, Resolution & Capture Mode Configuration
  const [resolutionPreset, setResolutionPresetState] = useState<CameraResolutionPreset>(() => {
    const saved = localStorage.getItem('journal_camera_resolution');
    return (saved as CameraResolutionPreset) || 'max';
  });
  const [captureMode, setCaptureModeState] = useState<CameraCaptureMode>(() => {
    const saved = localStorage.getItem('journal_camera_capture_mode');
    return saved === 'stream' ? 'stream' : 'still_photo';
  });
  const [imageAdjustments, setImageAdjustmentsState] = useState<CameraImageAdjustments>(() => {
    try {
      const saved = localStorage.getItem('journal_camera_adjustments');
      if (saved) {
        return { ...SUPER_CLEAR_CAMERA_ADJUSTMENTS, ...JSON.parse(saved) };
      }
    } catch (e) {}
    return { ...SUPER_CLEAR_CAMERA_ADJUSTMENTS };
  });

  // Live Hardware UVC Capabilities & Current Settings
  const [hardwareCapabilities, setHardwareCapabilities] = useState<CameraHardwareCapabilities>({});
  const [hardwareSettings, setHardwareSettings] = useState<CameraHardwareSettings>({});

  // Dual Camera Configuration
  const [boxCameraDeviceId, setBoxCameraDeviceIdState] = useState<string>(() => {
    return localStorage.getItem('journal_box_camera_id') || '';
  });
  const [bookCameraDeviceId, setBookCameraDeviceIdState] = useState<string>(() => {
    return localStorage.getItem('journal_book_camera_id') || '';
  });
  const [autoSwitchCamera, setAutoSwitchCameraState] = useState<boolean>(() => {
    const saved = localStorage.getItem('journal_auto_switch_camera');
    return saved === null ? true : saved === 'true';
  });

  // Camera Orientation & Flipping
  const [rotation, setRotationState] = useState<number>(() => {
    const saved = localStorage.getItem('journal_camera_rotation');
    return saved ? (parseInt(saved, 10) || 0) : 0;
  });
  const [flipHorizontal, setFlipHorizontalState] = useState<boolean>(() => {
    return localStorage.getItem('journal_camera_flip_h') === 'true';
  });
  const [flipVertical, setFlipVerticalState] = useState<boolean>(() => {
    return localStorage.getItem('journal_camera_flip_v') === 'true';
  });
  const [zoomLevel, setZoomLevelState] = useState<number>(() => {
    const saved = parseFloat(localStorage.getItem('journal_camera_zoom') || '1');
    if (Number.isFinite(saved) && saved >= 1 && saved <= 4) {
      return Math.round(saved * 100) / 100;
    }
    return 1;
  });
  const zoomLevelRef = useRef<number>(zoomLevel);
  zoomLevelRef.current = zoomLevel;

  const setZoomLevel = useCallback((next: number) => {
    const clamped = Math.round(Math.min(4, Math.max(1, next)) * 100) / 100;
    setZoomLevelState(clamped);
    zoomLevelRef.current = clamped;
    localStorage.setItem('journal_camera_zoom', String(clamped));
  }, []);

  const zoomIn = useCallback(() => {
    setZoomLevel(zoomLevelRef.current + 0.25);
  }, [setZoomLevel]);

  const zoomOut = useCallback(() => {
    setZoomLevel(zoomLevelRef.current - 0.25);
  }, [setZoomLevel]);

  const resetZoom = useCallback(() => {
    setZoomLevel(1);
  }, [setZoomLevel]);

  const setRotation = useCallback((deg: number) => {
    const normalized = ((deg % 360) + 360) % 360;
    setRotationState(normalized);
    localStorage.setItem('journal_camera_rotation', String(normalized));
  }, []);

  const rotateCamera = useCallback(() => {
    setRotationState((prev) => {
      const next = (prev + 90) % 360;
      localStorage.setItem('journal_camera_rotation', String(next));
      return next;
    });
  }, []);

  const setFlipHorizontal = useCallback((flipped: boolean) => {
    setFlipHorizontalState(flipped);
    localStorage.setItem('journal_camera_flip_h', String(flipped));
  }, []);

  const toggleFlipHorizontal = useCallback(() => {
    setFlipHorizontalState((prev) => {
      const next = !prev;
      localStorage.setItem('journal_camera_flip_h', String(next));
      return next;
    });
  }, []);

  const setFlipVertical = useCallback((flipped: boolean) => {
    setFlipVerticalState(flipped);
    localStorage.setItem('journal_camera_flip_v', String(flipped));
  }, []);

  const toggleFlipVertical = useCallback(() => {
    setFlipVerticalState((prev) => {
      const next = !prev;
      localStorage.setItem('journal_camera_flip_v', String(next));
      return next;
    });
  }, []);

  const resetOrientation = useCallback(() => {
    setRotation(0);
    setFlipHorizontal(false);
    setFlipVertical(false);
  }, [setRotation, setFlipHorizontal, setFlipVertical]);

  const [hasTorch, setHasTorch] = useState<boolean>(false);
  const [isTorchOn, setIsTorchOn] = useState<boolean>(false);

  const setBoxCameraDeviceId = useCallback((id: string) => {
    setBoxCameraDeviceIdState(id);
    localStorage.setItem('journal_box_camera_id', id);
  }, []);

  const setBookCameraDeviceId = useCallback((id: string) => {
    setBookCameraDeviceIdState(id);
    localStorage.setItem('journal_book_camera_id', id);
  }, []);

  const setAutoSwitchCamera = useCallback((enabled: boolean) => {
    setAutoSwitchCameraState(enabled);
    localStorage.setItem('journal_auto_switch_camera', String(enabled));
  }, []);

  const boxCameraDeviceIdRef = useRef<string>(boxCameraDeviceId);
  boxCameraDeviceIdRef.current = boxCameraDeviceId;

  const bookCameraDeviceIdRef = useRef<string>(bookCameraDeviceId);
  bookCameraDeviceIdRef.current = bookCameraDeviceId;

  const selectedDeviceIdRef = useRef<string>(selectedDeviceId);
  selectedDeviceIdRef.current = selectedDeviceId;

  const cameraErrorRef = useRef<string | null>(cameraError);
  cameraErrorRef.current = cameraError;

  const resolutionPresetRef = useRef<CameraResolutionPreset>(resolutionPreset);
  resolutionPresetRef.current = resolutionPreset;

  const captureModeRef = useRef<CameraCaptureMode>(captureMode);
  captureModeRef.current = captureMode;

  const imageAdjustmentsRef = useRef<CameraImageAdjustments>(imageAdjustments);
  imageAdjustmentsRef.current = imageAdjustments;

  const photoMaxResolutionRef = useRef<{ width: number; height: number } | null>(photoMaxResolution);
  photoMaxResolutionRef.current = photoMaxResolution;
  const stillPhotoFailedDeviceRef = useRef<string | null>(null);
  const lazyCapsAttemptedDeviceRef = useRef<string | null>(null);

  const setCaptureMode = useCallback((mode: CameraCaptureMode) => {
    setCaptureModeState(mode);
    captureModeRef.current = mode;
    localStorage.setItem('journal_camera_capture_mode', mode);
  }, []);

  const setImageAdjustments = useCallback((next: Partial<CameraImageAdjustments> | CameraImageAdjustments) => {
    setImageAdjustmentsState((prev) => {
      const merged = { ...prev, ...next };
      imageAdjustmentsRef.current = merged;
      localStorage.setItem('journal_camera_adjustments', JSON.stringify(merged));
      return merged;
    });
  }, []);

  const resetImageAdjustments = useCallback(() => {
    const reset = { ...DEFAULT_CAMERA_ADJUSTMENTS };
    setImageAdjustmentsState(reset);
    imageAdjustmentsRef.current = reset;
    localStorage.setItem('journal_camera_adjustments', JSON.stringify(reset));
  }, []);

  // Load available video devices
  const updateDeviceList = useCallback(async (activeStreamDeviceId?: string): Promise<CameraDevice[]> => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return [];
      }
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const videoDevs = allDevices
        .filter((d) => d.kind === 'videoinput')
        .map((d, index) => ({
          deviceId: d.deviceId,
          label: d.label || `Camera ${index + 1}`
        }));

      setDevices(videoDevs);

      // Only persist real non-empty deviceIds (before permission is granted, browsers return empty deviceId)
      const usableDevs = videoDevs.filter((d) => Boolean(d.deviceId));
      if (usableDevs.length > 0) {
        const curBox = boxCameraDeviceIdRef.current;
        const curBook = bookCameraDeviceIdRef.current;
        const curSelected = selectedDeviceIdRef.current;

        // Auto-assign default box camera (Cam 1) and book camera (Cam 2) if not already set
        if (!curBox || !usableDevs.some(d => d.deviceId === curBox)) {
          setBoxCameraDeviceId(usableDevs[0].deviceId);
        }
        if (usableDevs.length > 1) {
          if (!curBook || !usableDevs.some(d => d.deviceId === curBook)) {
            setBookCameraDeviceId(usableDevs[1].deviceId);
          }
        } else if (!curBook || !usableDevs.some(d => d.deviceId === curBook)) {
          setBookCameraDeviceId(usableDevs[0].deviceId);
        }

        // Prefer the actual live stream's deviceId if provided so we don't needlessly reopen the camera
        const preferredId =
          activeStreamDeviceId && usableDevs.some((d) => d.deviceId === activeStreamDeviceId)
            ? activeStreamDeviceId
            : usableDevs[0].deviceId;

        if (!curSelected || !usableDevs.some(d => d.deviceId === curSelected)) {
          if (activeStreamDeviceId && preferredId === activeStreamDeviceId) {
            skipNextSelectedEffectRef.current = true;
          }
          setSelectedDeviceId(preferredId);
          selectedDeviceIdRef.current = preferredId;
          localStorage.setItem('journal_active_camera_id', preferredId);
        }
      }

      return videoDevs;
    } catch (err: any) {
      console.error('Error enumerating cameras:', err);
      return [];
    }
  }, [setBoxCameraDeviceId, setBookCameraDeviceId]);

  // Attach media stream to video element safely and reliably
  const attachStreamToVideo = useCallback((stream: MediaStream) => {
    const video = videoRef.current;
    if (!video) return;

    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }

    const checkReady = () => {
      setIsStreaming(true);
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setResolution({ width: video.videoWidth, height: video.videoHeight });
      }
    };

    video.onloadedmetadata = checkReady;
    video.onloadeddata = checkReady;
    video.oncanplay = checkReady;
    video.onplaying = checkReady;

    video.play().then(() => {
      checkReady();
    }).catch((playErr: any) => {
      if (playErr.name !== 'AbortError') {
        console.warn('Video play warning:', playErr);
      }
    });

    setIsStreaming(true);
  }, []);

  // Start camera stream with configured resolution preset, progressive fallbacks & hardware capability probing
  const startCamera = useCallback(async (
    deviceId?: string,
    overridePreset?: CameraResolutionPreset,
    skipAutoHwTune: boolean = false
  ) => {
    const requestId = ++activeRequestId.current;
    isStartingCameraRef.current = true;
    setCameraError(null);
    setIsTorchOn(false);

    // Check browser MediaDevices availability (e.g. blocked on non-localhost plain HTTP)
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      isStartingCameraRef.current = false;
      setIsStreaming(false);
      const isInsecureLanHttp =
        typeof window !== 'undefined' &&
        window.location.protocol === 'http:' &&
        window.location.hostname !== 'localhost' &&
        window.location.hostname !== '127.0.0.1';
      setCameraError(
        isInsecureLanHttp
          ? `Browser blocked camera on insecure HTTP (${window.location.origin}). Open http://localhost:3001 on this PC or use https://${window.location.hostname}:3443.`
          : 'Camera API is unavailable in this browser context. Please use Chrome or Edge on http://localhost:3001 or HTTPS.'
      );
      return;
    }

    // Stop existing stream cleanly and allow Windows UVC/MediaFoundation a brief release settle
    let hadActiveTrack = false;
    if (streamRef.current) {
      try {
        const tracks = streamRef.current.getTracks();
        hadActiveTrack = tracks.some((t) => t.readyState === 'live');
        tracks.forEach((track) => track.stop());
      } catch (e) {}
      streamRef.current = null;
    }
    if (videoRef.current && videoRef.current.srcObject) {
      videoRef.current.srcObject = null;
    }

    if (hadActiveTrack) {
      await new Promise((resolve) => setTimeout(resolve, 180));
      if (requestId !== activeRequestId.current) return;
    }

    const preset = overridePreset || resolutionPresetRef.current || 'max';
    const idealResConstraints = getResolutionConstraints(preset, false);
    const exactModesToTry = getExactFallbackModesForPreset(preset);
    const requestedDeviceId = deviceId && deviceId.trim() ? deviceId.trim() : undefined;

    try {
      // Build progressive fallback ladder prioritizing exact 4:3 high-MP sensor pins so Chromium
      // locks 5104x3828 -> 4608x3456 -> 3264x2448 instead of silently downgrading to 16:9 1080p
      const attemptSpecs: { label: string; video: MediaTrackConstraints | boolean; usedFullPreset: boolean }[] = [];

      if (requestedDeviceId) {
        for (let i = 0; i < exactModesToTry.length; i++) {
          const mode = exactModesToTry[i];
          attemptSpecs.push({
            label: `target-exact-${mode.label}`,
            video: {
              deviceId: { exact: requestedDeviceId },
              width: { exact: mode.width },
              height: { exact: mode.height },
              aspectRatio: { ideal: mode.width / mode.height }
            },
            usedFullPreset: i === 0
          });
        }
        attemptSpecs.push({
          label: 'target-ideal-preset',
          video: { deviceId: { exact: requestedDeviceId }, ...idealResConstraints },
          usedFullPreset: true
        });
        if (preset !== '1080p') {
          attemptSpecs.push({
            label: 'target-1080p',
            video: { deviceId: { exact: requestedDeviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } },
            usedFullPreset: false
          });
        }
        attemptSpecs.push({
          label: 'target-720p',
          video: { deviceId: { exact: requestedDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
          usedFullPreset: false
        });
        attemptSpecs.push({
          label: 'target-default',
          video: { deviceId: { exact: requestedDeviceId } },
          usedFullPreset: false
        });
      }

      // Default / fallback camera attempts (no restrictive exact deviceId or facingMode that can break desktop UVC cams)
      for (let i = 0; i < exactModesToTry.length; i++) {
        const mode = exactModesToTry[i];
        attemptSpecs.push({
          label: `default-exact-${mode.label}`,
          video: {
            width: { exact: mode.width },
            height: { exact: mode.height },
            aspectRatio: { ideal: mode.width / mode.height }
          },
          usedFullPreset: i === 0
        });
      }
      attemptSpecs.push({
        label: 'default-ideal-preset',
        video: { ...idealResConstraints },
        usedFullPreset: true
      });
      if (preset !== '1080p') {
        attemptSpecs.push({
          label: 'default-1080p',
          video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
          usedFullPreset: false
        });
      }
      attemptSpecs.push({
        label: 'default-720p',
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        usedFullPreset: false
      });
      attemptSpecs.push({
        label: 'default-bare',
        video: true,
        usedFullPreset: false
      });

      let stream: MediaStream | null = null;
      let openedWithFullPreset = false;
      let lastErr: any = null;

      for (const spec of attemptSpecs) {
        if (requestId !== activeRequestId.current) return;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: spec.video
          });
          openedWithFullPreset = spec.usedFullPreset;
          break;
        } catch (attemptErr: any) {
          lastErr = attemptErr;
          if (attemptErr?.name === 'NotAllowedError' || attemptErr?.name === 'PermissionDeniedError') {
            throw attemptErr;
          }
          console.warn(`[useCamera] Attempt "${spec.label}" failed (${attemptErr?.name || 'Error'}):`, attemptErr?.message || attemptErr);
        }
      }

      // If default camera failed (e.g. device 0 is a virtual/IR/busy camera), probe each enumerated videoinput device directly
      if (!stream && navigator.mediaDevices.enumerateDevices) {
        try {
          const allDevs = await navigator.mediaDevices.enumerateDevices();
          const candidateDevs = allDevs.filter(
            (d) => d.kind === 'videoinput' && d.deviceId && d.deviceId !== requestedDeviceId
          );
          for (const cand of candidateDevs) {
            if (requestId !== activeRequestId.current) return;
            try {
              stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { deviceId: { exact: cand.deviceId } }
              });
              openedWithFullPreset = false;
              console.info(`[useCamera] Recovered camera via enumerated device: ${cand.label || cand.deviceId}`);
              break;
            } catch (candErr: any) {
              lastErr = candErr;
              if (candErr?.name === 'NotAllowedError' || candErr?.name === 'PermissionDeniedError') {
                throw candErr;
              }
            }
          }
        } catch (enumProbeErr: any) {
          if (enumProbeErr?.name === 'NotAllowedError' || enumProbeErr?.name === 'PermissionDeniedError') {
            throw enumProbeErr;
          }
        }
      }

      // Final transient retry for Windows UVC busy/settling locks
      if (!stream && (lastErr?.name === 'NotReadableError' || lastErr?.name === 'TrackStartError')) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        if (requestId !== activeRequestId.current) return;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
          openedWithFullPreset = false;
        } catch (retryErr) {
          lastErr = retryErr;
        }
      }

      if (!stream) {
        throw lastErr || new Error('Unable to open any camera device');
      }

      // If a newer startCamera request was made while awaiting getUserMedia, discard this stream
      if (requestId !== activeRequestId.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      let videoTrack = stream.getVideoTracks()[0];

      // Inspect capabilities & safely upgrade to true native max sensor resolution when preset is 'max'
      let rawCaps: any = null;
      try {
        rawCaps = (videoTrack as any)?.getCapabilities?.() || null;
      } catch (e) {}

      const initialSettings = videoTrack?.getSettings();
      const devIdForUpgrade = initialSettings?.deviceId || requestedDeviceId || '';

      if (
        (preset === 'max' || preset === '1080p') &&
        openedWithFullPreset &&
        videoTrack &&
        !failedMaxUpgradeDevicesRef.current.has(devIdForUpgrade)
      ) {
        const targetW = NATIVE_MAX_RESOLUTION.width;
        const targetH = NATIVE_MAX_RESOLUTION.height;
        const canSupportTarget =
          !rawCaps?.width?.max ||
          !rawCaps?.height?.max ||
          (rawCaps.width.max >= targetW && rawCaps.height.max >= targetH);

        if (canSupportTarget && (initialSettings?.width !== targetW || initialSettings?.height !== targetH)) {
          let locked = false;
          try {
            await videoTrack.applyConstraints({
              width: { exact: targetW },
              height: { exact: targetH }
            });
            const afterSettings = videoTrack.getSettings();
            if (afterSettings.width === targetW && afterSettings.height === targetH) {
              locked = true;
            }
          } catch (lockErr) {
            console.warn('[useCamera] 1920x1080 applyConstraints fallback:', lockErr);
          }

          // Windows UVC/MediaFoundation often keeps the initial pin unless stream is reopened at exact 1920x1080
          if (!locked) {
            const fallbackW = initialSettings?.width || 1920;
            const fallbackH = initialSettings?.height || 1080;
            try {
              stream.getTracks().forEach((t) => t.stop());
              // Wait for Windows UVC/MediaFoundation to release the hardware pin before reopening
              await new Promise((resolve) => setTimeout(resolve, 220));
              if (requestId !== activeRequestId.current) return;

              let reopened: MediaStream;
              try {
                reopened = await navigator.mediaDevices.getUserMedia({
                  audio: false,
                  video: {
                    ...(devIdForUpgrade ? { deviceId: { exact: devIdForUpgrade } } : {}),
                    width: { exact: targetW },
                    height: { exact: targetH }
                  }
                });
              } catch (exactReopenErr) {
                reopened = await navigator.mediaDevices.getUserMedia({
                  audio: false,
                  video: {
                    ...(devIdForUpgrade ? { deviceId: { exact: devIdForUpgrade } } : {}),
                    width: { ideal: targetW },
                    height: { ideal: targetH }
                  }
                });
              }
              if (requestId !== activeRequestId.current) {
                reopened.getTracks().forEach((t) => t.stop());
                return;
              }
              stream = reopened;
              videoTrack = stream.getVideoTracks()[0];
              rawCaps = (videoTrack as any)?.getCapabilities?.() || rawCaps;
            } catch (reopenErr) {
              console.warn('[useCamera] Reopen at 1920x1080 failed, recovering working stream:', reopenErr);
              failedMaxUpgradeDevicesRef.current.add(devIdForUpgrade);
              await new Promise((resolve) => setTimeout(resolve, 220));
              if (requestId !== activeRequestId.current) return;

              // Recover the previously working resolution so we NEVER leave stream in a stopped/ended state
              let recovered: MediaStream | null = null;
              const recoveryConstraints: (MediaTrackConstraints | boolean)[] = [
                {
                  ...(devIdForUpgrade ? { deviceId: { exact: devIdForUpgrade } } : {}),
                  width: { ideal: fallbackW },
                  height: { ideal: fallbackH }
                },
                devIdForUpgrade ? { deviceId: { exact: devIdForUpgrade } } : true,
                true
              ];
              for (const rc of recoveryConstraints) {
                try {
                  recovered = await navigator.mediaDevices.getUserMedia({ audio: false, video: rc });
                  break;
                } catch (recErr) {}
              }
              if (!recovered) {
                throw reopenErr;
              }
              if (requestId !== activeRequestId.current) {
                recovered.getTracks().forEach((t) => t.stop());
                return;
              }
              stream = recovered;
              videoTrack = stream.getVideoTracks()[0];
              rawCaps = (videoTrack as any)?.getCapabilities?.() || rawCaps;
            }
          }
        }
      }

      // Restore saved per-device UVC hardware tuning, or apply super-clear defaults for Native Max
      const effectiveDeviceId = videoTrack?.getSettings()?.deviceId || requestedDeviceId || '';
      if (effectiveDeviceId && videoTrack) {
        try {
          const savedHwRaw = localStorage.getItem(`journal_cam_hw_${effectiveDeviceId}`);
          if (savedHwRaw) {
            const savedHw = JSON.parse(savedHwRaw) as CameraHardwareSettings;
            const advConstraints: Record<string, any>[] = [];
            for (const [k, v] of Object.entries(savedHw)) {
              if (v !== undefined && rawCaps && k in rawCaps) {
                advConstraints.push({ [k]: v });
              }
            }
            if (advConstraints.length > 0) {
              await (videoTrack as any).applyConstraints({ advanced: advConstraints });
            }
          } else if (!skipAutoHwTune && preset === 'max' && rawCaps) {
            const crispAdv: Record<string, any>[] = [];
            if (Array.isArray(rawCaps.focusMode) && rawCaps.focusMode.includes('continuous')) {
              crispAdv.push({ focusMode: 'continuous' });
            }
            if (Array.isArray(rawCaps.exposureMode) && rawCaps.exposureMode.includes('continuous')) {
              crispAdv.push({ exposureMode: 'continuous' });
            }
            if (Array.isArray(rawCaps.whiteBalanceMode) && rawCaps.whiteBalanceMode.includes('continuous')) {
              crispAdv.push({ whiteBalanceMode: 'continuous' });
            }
            const sharpRange = extractNumericRange(rawCaps.sharpness);
            if (sharpRange && sharpRange.max > sharpRange.min) {
              const rawTarget = sharpRange.min + (sharpRange.max - sharpRange.min) * 0.7;
              const stepped = Math.round((rawTarget - sharpRange.min) / sharpRange.step) * sharpRange.step + sharpRange.min;
              const clamped = Math.min(sharpRange.max, Math.max(sharpRange.min, stepped));
              crispAdv.push({ sharpness: clamped });
            }
            if (crispAdv.length > 0) {
              await (videoTrack as any).applyConstraints({ advanced: crispAdv });
            }
          }
        } catch (hwRestoreErr) {
          console.warn('[useCamera] Could not apply UVC hardware settings:', hwRestoreErr);
        }
      }

      if (requestId !== activeRequestId.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      attachStreamToVideo(stream);

      const finalSettings = videoTrack?.getSettings();
      const videoEl = videoRef.current;
      if (videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        setResolution({ width: videoEl.videoWidth, height: videoEl.videoHeight });
      } else if (finalSettings?.width && finalSettings?.height) {
        setResolution({ width: finalSettings.width, height: finalSettings.height });
      }

      // Probe hardware UVC controls & torch support
      try {
        const latestCaps = (videoTrack as any)?.getCapabilities?.() || rawCaps;
        setHasTorch(Boolean(latestCaps && 'torch' in latestCaps));
        setHardwareCapabilities(extractHardwareCapabilities(latestCaps));
        setHardwareSettings(extractHardwareSettings(finalSettings));
      } catch (e) {
        setHasTorch(false);
        setHardwareCapabilities({});
        setHardwareSettings({});
      }

      // Probe hardware still-photo capabilities (Windows Camera Photo Pin equivalent — allow up to 3.5s for high-MP CZUR sensors)
      setPhotoMaxResolution(null);
      if (videoTrack && 'ImageCapture' in window) {
        try {
          const ic = new (window as any).ImageCapture(videoTrack);
          const photoCaps = await Promise.race([
            ic.getPhotoCapabilities(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500))
          ]);
          if (photoCaps?.imageWidth?.max && photoCaps?.imageHeight?.max) {
            setPhotoMaxResolution({
              width: photoCaps.imageWidth.max,
              height: photoCaps.imageHeight.max
            });
            console.info(
              `[useCamera] Hardware still-photo pin detected: max ${photoCaps.imageWidth.max}x${photoCaps.imageHeight.max}`
            );
          }
        } catch (icErr) {
          // Camera does not support still-photo capabilities; stream mode handles capture cleanly
        }
      }

      await updateDeviceList(effectiveDeviceId);
    } catch (err: any) {
      if (requestId !== activeRequestId.current) return;

      console.error('Error starting camera stream:', err);
      setIsStreaming(false);

      // Still enumerate available devices so the user can see/select cameras even when startup fails
      await updateDeviceList();

      const errName = err?.name || '';
      const errMsg = err?.message || '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setCameraError(
          'Camera access was denied. Click the camera/lock icon in your browser address bar to Allow camera access, and ensure Windows Settings → Privacy & security → Camera → "Let desktop apps access your camera" is ON.'
        );
      } else if (errName === 'NotReadableError' || errName === 'TrackStartError') {
        setCameraError(
          'Camera is currently busy or locked by another application (such as the Windows Camera app, CZUR Scanner, Teams/Zoom, or another browser tab). Close other camera apps and click Retry.'
        );
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setCameraError(
          'No camera detected by the browser. If Windows Camera works, turn ON "Let desktop apps access your camera" in Windows Privacy Settings → Camera, then click Retry.'
        );
      } else if (errName === 'OverconstrainedError') {
        setCameraError(
          'Camera rejected the requested resolution setting. Click Retry or lower Sensor Resolution to 1080p in Quality settings.'
        );
      } else {
        setCameraError(
          `Camera could not start (${errName || 'Error'}${errMsg ? `: ${errMsg}` : ''}). Please verify camera connection and click Retry.`
        );
      }
    } finally {
      if (requestId === activeRequestId.current) {
        isStartingCameraRef.current = false;
      }
    }
  }, [attachStreamToVideo, updateDeviceList]);

  // Change active resolution preset and restart camera stream to apply it
  const setResolutionPreset = useCallback((preset: CameraResolutionPreset) => {
    setResolutionPresetState(preset);
    resolutionPresetRef.current = preset;
    localStorage.setItem('journal_camera_resolution', preset);
    startCamera(selectedDeviceIdRef.current, preset);
  }, [startCamera]);

  // Apply a live UVC hardware constraint (sharpness, brightness, contrast, focus, exposure, etc.)
  const applyHardwareSetting = useCallback(async (
    key: keyof CameraHardwareSettings,
    value: number | string
  ) => {
    const stream = streamRef.current;
    const videoTrack = stream?.getVideoTracks()[0];
    if (!videoTrack) return false;

    const devId = selectedDeviceIdRef.current || videoTrack.getSettings()?.deviceId || '';

    // Optimistic UI update
    setHardwareSettings((prev) => {
      const next = { ...prev, [key]: value };
      if (devId) {
        try {
          localStorage.setItem(`journal_cam_hw_${devId}`, JSON.stringify(next));
        } catch (e) {}
      }
      return next;
    });

    try {
      await (videoTrack as any).applyConstraints({
        advanced: [{ [key]: value }]
      });
      const updated = videoTrack.getSettings();
      setHardwareSettings(extractHardwareSettings(updated));
      return true;
    } catch (err) {
      console.warn(`[useCamera] Hardware constraint "${String(key)}" failed:`, err);
      try {
        setHardwareSettings(extractHardwareSettings(videoTrack.getSettings()));
      } catch (e) {}
      return false;
    }
  }, []);

  // Reset UVC hardware controls for current camera back to driver defaults
  const resetHardwareSettings = useCallback(async () => {
    const devId = selectedDeviceIdRef.current;
    if (devId) {
      localStorage.removeItem(`journal_cam_hw_${devId}`);
    }
    const stream = streamRef.current;
    const videoTrack = stream?.getVideoTracks()[0];
    if (videoTrack) {
      try {
        const caps = (videoTrack as any)?.getCapabilities?.();
        const resetAdv: Record<string, any>[] = [];
        if (caps?.exposureMode?.includes('continuous')) resetAdv.push({ exposureMode: 'continuous' });
        if (caps?.focusMode?.includes('continuous')) resetAdv.push({ focusMode: 'continuous' });
        if (caps?.whiteBalanceMode?.includes('continuous')) resetAdv.push({ whiteBalanceMode: 'continuous' });
        if (resetAdv.length > 0) {
          await (videoTrack as any).applyConstraints({ advanced: resetAdv });
        }
      } catch (e) {}
    }
    await startCamera(devId, undefined, true);
  }, [startCamera]);

  // Switch camera (avoids double-calling startCamera when selectedDeviceId state triggers effect)
  const switchCamera = useCallback((newDeviceId: string) => {
    if (!newDeviceId) {
      startCamera(undefined);
      return;
    }
    if (newDeviceId === selectedDeviceIdRef.current) {
      startCamera(newDeviceId);
      return;
    }
    skipNextSelectedEffectRef.current = true;
    setSelectedDeviceId(newDeviceId);
    selectedDeviceIdRef.current = newDeviceId;
    localStorage.setItem('journal_active_camera_id', newDeviceId);
    startCamera(newDeviceId);
  }, [startCamera]);

  // Explicit user-triggered retry (clears failed-max cache, re-enumerates hardware, restarts stream)
  const retryCamera = useCallback(async () => {
    failedMaxUpgradeDevicesRef.current.clear();
    await updateDeviceList();
    await startCamera(selectedDeviceIdRef.current || undefined);
  }, [updateDeviceList, startCamera]);

  // Ensure camera stream is actively connected and playing on video element (no blackouts)
  const ensureStreamPlaying = useCallback(() => {
    // Do not interrupt an in-progress getUserMedia / permission prompt / slow sensor init
    if (isStartingCameraRef.current) return;

    const stream = streamRef.current;
    const video = videoRef.current;

    // 1. If stream does not exist or video track has stopped/ended
    if (!stream) {
      if (!cameraErrorRef.current) {
        startCamera(selectedDeviceIdRef.current);
      }
      return;
    }

    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState === 'ended') {
      console.warn('[useCamera] Video track ended. Restarting camera stream...');
      startCamera(selectedDeviceIdRef.current);
      return;
    }

    // 2. If stream exists and is live, ensure video element has srcObject and is actively playing
    if (video) {
      if (video.srcObject !== stream) {
        attachStreamToVideo(stream);
      } else if (video.paused) {
        video.play().catch((playErr: any) => {
          if (playErr.name !== 'AbortError') {
            console.warn('[useCamera] Video play resume error:', playErr);
          }
        });
      }
      setIsStreaming(true);
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setResolution({ width: video.videoWidth, height: video.videoHeight });
      }
    }
  }, [startCamera, attachStreamToVideo]);

  // Quick switch toggle between Box Camera (Cam 1) and Book Camera (Cam 2)
  const quickSwitchCamera = useCallback(() => {
    if (devices.length < 2) return;

    // If currently on box camera, switch to book camera; otherwise switch to box camera
    if (selectedDeviceId === boxCameraDeviceId && bookCameraDeviceId) {
      switchCamera(bookCameraDeviceId);
    } else if (boxCameraDeviceId) {
      switchCamera(boxCameraDeviceId);
    } else {
      const otherDevice = devices.find(d => d.deviceId !== selectedDeviceId);
      if (otherDevice) {
        switchCamera(otherDevice.deviceId);
      }
    }
  }, [devices, selectedDeviceId, boxCameraDeviceId, bookCameraDeviceId, switchCamera]);

  // Auto-switch camera based on current capture step
  const autoSwitchForStep = useCallback((step: string) => {
    if (!autoSwitchCamera || devices.length < 2) return;

    if (step === 'CAPTURE_SHOT_1' || step === 'CAPTURE_SHOT_2') {
      const targetId = boxCameraDeviceId || devices[0]?.deviceId;
      if (targetId && targetId !== selectedDeviceId) {
        switchCamera(targetId);
      }
    } else if (step.startsWith('CAPTURE_SHOT_')) {
      const targetId = bookCameraDeviceId || devices[1]?.deviceId || devices[0]?.deviceId;
      if (targetId && targetId !== selectedDeviceId) {
        switchCamera(targetId);
      }
    }
  }, [autoSwitchCamera, devices, boxCameraDeviceId, bookCameraDeviceId, selectedDeviceId, switchCamera]);

  // Toggle flashlight / torch on smartphones
  const toggleTorch = useCallback(async () => {
    if (!streamRef.current) return;
    const track = streamRef.current.getVideoTracks()[0];
    if (track) {
      try {
        const nextState = !isTorchOn;
        await (track as any).applyConstraints({
          advanced: [{ torch: nextState }]
        });
        setIsTorchOn(nextState);
      } catch (err) {
        console.warn('Torch toggle error:', err);
      }
    }
  }, [isTorchOn]);

  // Process a raw video element or full-res ImageBitmap into a watermarked, tuned JPEG (preserving 100% of native sensor pixels)
  const renderSourceToCaptureResult = useCallback((
    source: CanvasImageSource,
    srcWidth: number,
    srcHeight: number,
    opts: CaptureOptions,
    usedStillPhoto: boolean
  ): CaptureResult | null => {
    const quality = Math.min(1, Math.max(0.5, opts.quality ?? 1));
    const adj = opts.adjustments || imageAdjustmentsRef.current || SUPER_CLEAR_CAMERA_ADJUSTMENTS;
    const effectiveZoom = Math.min(4, Math.max(1, zoomLevelRef.current || 1));
    const activePreset = resolutionPresetRef.current || 'max';
    const isLocked1080p = activePreset === 'max' || activePreset === '1080p';
    const presetSpec = CAMERA_RESOLUTION_PRESETS.find((p) => p.id === activePreset);

    // Guarantee 1920x1080 (16:9) output for Native Max / 1080p (or 1080x1920 when rotated 90/270)
    // and honor target aspect ratio for any explicit 16:9 / 4:3 preset even if UVC still pin returns a different ratio
    let outW = isLocked1080p ? NATIVE_MAX_RESOLUTION.width : srcWidth;
    let outH = isLocked1080p ? NATIVE_MAX_RESOLUTION.height : srcHeight;
    if (!isLocked1080p && presetSpec && presetSpec.width > 0 && presetSpec.height > 0) {
      const targetAspect = presetSpec.width / presetSpec.height;
      const srcAspectCheck = srcWidth / srcHeight;
      if (Math.abs(srcAspectCheck - targetAspect) > 0.02) {
        if (srcAspectCheck > targetAspect) {
          outW = Math.round(srcHeight * targetAspect);
          outH = srcHeight;
        } else {
          outW = srcWidth;
          outH = Math.round(srcWidth / targetAspect);
        }
      }
    }

    // 0. Strip any genuine baked-in black pillarbox bars (e.g. CZUR 04fc:6333 4:3-in-16:9 frames)
    const pillarbox = detectPillarboxCrop(source, srcWidth, srcHeight);
    const activeW = pillarbox.hasBars
      ? Math.max(64, Math.round(srcWidth * (1 - 2 * pillarbox.barFrac)))
      : srcWidth;
    const activeH = srcHeight;

    // 1. Aspect-preserving center crop inside active region (zero distortion; zero crop when source is already 16:9)
    let baseSw = activeW;
    let baseSh = activeH;
    const srcAspect = activeW / activeH;
    const dstAspect = outW / outH;
    if (Math.abs(srcAspect - dstAspect) > 0.01) {
      if (srcAspect > dstAspect) {
        baseSw = Math.round(activeH * dstAspect);
      } else {
        baseSh = Math.round(activeW / dstAspect);
      }
    }

    // 2. Apply lossless center-crop zoom inside the aspect-matched region (matches live viewfinder 1:1)
    const cropW = effectiveZoom > 1 ? Math.max(64, Math.round(baseSw / effectiveZoom)) : baseSw;
    const cropH = effectiveZoom > 1 ? Math.max(64, Math.round(baseSh / effectiveZoom)) : baseSh;
    const sx = Math.round((srcWidth - cropW) / 2);
    const sy = Math.round((srcHeight - cropH) / 2);

    // 3. Two-step supersampling when downscaling > 2x (prevents aliasing on high-MP CZUR still captures)
    let drawSource: CanvasImageSource = source;
    let drawSx = sx;
    let drawSy = sy;
    let drawSw = cropW;
    let drawSh = cropH;
    if (cropW > outW * 2 && cropH > outH * 2) {
      const midCanvas = document.createElement('canvas');
      midCanvas.width = outW * 2;
      midCanvas.height = outH * 2;
      const midCtx = midCanvas.getContext('2d');
      if (midCtx) {
        midCtx.imageSmoothingEnabled = true;
        midCtx.imageSmoothingQuality = 'high';
        midCtx.drawImage(source, sx, sy, cropW, cropH, 0, 0, midCanvas.width, midCanvas.height);
        drawSource = midCanvas;
        drawSx = 0;
        drawSy = 0;
        drawSw = midCanvas.width;
        drawSh = midCanvas.height;
      }
    }

    const canvas = document.createElement('canvas');
    const isSwapped = rotation === 90 || rotation === 270;
    canvas.width = isSwapped ? outH : outW;
    canvas.height = isSwapped ? outW : outH;

    // NOTE: no willReadFrequently here — a CPU-backed canvas makes drawImage(video) return black on some GPU/webcam drivers
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const hasCssFilter =
      adj.brightness !== 100 || adj.contrast !== 100 || adj.saturation !== 100;

    ctx.save();
    if (hasCssFilter) {
      ctx.filter = `brightness(${adj.brightness}%) contrast(${adj.contrast}%) saturate(${adj.saturation}%)`;
    }
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(flipHorizontal ? -1 : 1, flipVertical ? -1 : 1);
    ctx.drawImage(drawSource, drawSx, drawSy, drawSw, drawSh, -outW / 2, -outH / 2, outW, outH);
    ctx.restore();
    ctx.filter = 'none';

    // Verify frame is not completely black/empty (sample a downscaled copy of the WHOLE frame, not just a corner)
    try {
      const probe = document.createElement('canvas');
      probe.width = 64;
      probe.height = 64;
      const pctx = probe.getContext('2d', { willReadFrequently: true });
      let nonZero = 1;
      if (pctx) {
        pctx.drawImage(canvas, 0, 0, 64, 64);
        const sample = pctx.getImageData(0, 0, 64, 64).data;
        nonZero = 0;
        for (let i = 0; i < sample.length; i += 4) {
          if (sample[i] > 4 || sample[i + 1] > 4 || sample[i + 2] > 4) {
            nonZero++;
          }
        }
      }
      if (nonZero === 0) {
        console.warn('[useCamera] Captured frame is completely blank/black.');
        return null;
      }
    } catch (e) {}

    // Measure genuine frame sharpness before optional clarity boost & watermark
    const sharpnessScore = calculateSharpnessScore(canvas);
    const blurry = isImageBlurry(sharpnessScore);

    // Luminance unsharp-mask clarity boost for super-clear document text and barcodes
    if (adj.sharpness > 0) {
      applySharpnessBoost(canvas, adj.sharpness);
    }

    // Apply audit watermark overlay if provided
    if (opts.watermark) {
      drawAuditWatermark(canvas, opts.watermark);
    }

    // On high-MP captures (> 3MP), JPEG quality 1.0 disables quantization and bloats files 3-4x (15-25MB)
    // with zero visible improvement over 0.93, causing slow uploads and browser memory lag.
    const totalPixels = canvas.width * canvas.height;
    const effectiveJpegQuality = totalPixels > 3_000_000 && quality >= 0.95 ? 0.93 : quality;
    const base64Data = canvas.toDataURL('image/jpeg', effectiveJpegQuality);
    setLastCaptureInfo({
      width: canvas.width,
      height: canvas.height,
      usedStillPhoto
    });

    return {
      base64Data,
      sharpnessScore,
      isBlurry: blurry,
      capturedWidth: canvas.width,
      capturedHeight: canvas.height,
      usedStillPhoto
    };
  }, [rotation, flipHorizontal, flipVertical]);

  // Capture high-resolution snapshot (uses hardware ImageCapture still-photo pin when enabled, with seamless video fallback)
  const captureSnapshot = useCallback(async (options?: number | CaptureOptions): Promise<CaptureResult | null> => {
    if (!videoRef.current) return null;
    const video = videoRef.current;

    const opts: CaptureOptions = typeof options === 'number'
      ? { quality: options }
      : (options || { quality: 1 });

    const effectiveMode = opts.captureMode || captureModeRef.current || 'still_photo';

    // 1. Try Hardware Still Photo (ImageCapture.takePhoto) if enabled — matches Windows Camera App still-image pin quality
    const activeDeviceKey = selectedDeviceId || 'default';
    if (effectiveMode === 'still_photo' && streamRef.current && 'ImageCapture' in window && stillPhotoFailedDeviceRef.current !== activeDeviceKey) {
      const videoTrack = streamRef.current.getVideoTracks()[0];
      if (videoTrack && videoTrack.readyState === 'live') {
        try {
          const imageCapture = new (window as any).ImageCapture(videoTrack);
          const photoSettings: Record<string, number> = {};

          const preset = resolutionPresetRef.current;
          let maxPhoto = photoMaxResolutionRef.current;

          // Lazy-probe hardware still-photo capabilities once per device if initial startup probe timed out
          if (!maxPhoto && lazyCapsAttemptedDeviceRef.current !== activeDeviceKey) {
            lazyCapsAttemptedDeviceRef.current = activeDeviceKey;
            try {
              const lazyCaps = await Promise.race([
                imageCapture.getPhotoCapabilities(),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 500))
              ]);
              if (lazyCaps?.imageWidth?.max && lazyCaps?.imageHeight?.max) {
                maxPhoto = { width: lazyCaps.imageWidth.max, height: lazyCaps.imageHeight.max };
                setPhotoMaxResolution(maxPhoto);
              }
            } catch (e) {}
          }

          if (preset === 'max') {
            if (maxPhoto) {
              photoSettings.imageWidth = maxPhoto.width;
              photoSettings.imageHeight = maxPhoto.height;
            }
          } else {
            const presetObj = CAMERA_RESOLUTION_PRESETS.find((p) => p.id === preset);
            if (presetObj) {
              photoSettings.imageWidth = maxPhoto ? Math.min(presetObj.width, maxPhoto.width) : presetObj.width;
              photoSettings.imageHeight = maxPhoto ? Math.min(presetObj.height, maxPhoto.height) : presetObj.height;
            }
          }

          const takePhotoWithFallback = async (): Promise<Blob> => {
            try {
              return await Promise.race([
                imageCapture.takePhoto(Object.keys(photoSettings).length > 0 ? photoSettings : undefined),
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error('takePhoto timeout')), 2500)
                )
              ]);
            } catch (paramErr) {
              if (Object.keys(photoSettings).length > 0) {
                // Retry with no explicit dimensions in case driver rejects photoSettings object
                return await Promise.race([
                  imageCapture.takePhoto(),
                  new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error('takePhoto retry timeout')), 2500)
                  )
                ]);
              }
              throw paramErr;
            }
          };

          const blob: Blob = await takePhotoWithFallback();

          if (blob && blob.size > 1024) {
            const bitmap = await createImageBitmap(blob);
            try {
              const streamPixels = (video.videoWidth || 0) * (video.videoHeight || 0);
              const stillPixels = bitmap.width * bitmap.height;

              // Never allow a lower-resolution UVC still pin to downgrade a higher-resolution live video stream,
              // but always accept full-sensor high-MP still photos (e.g. 4:3 19.5MP / 12MP / 8MP) for crisp readable text
              if (bitmap.width >= 20 && bitmap.height >= 20 && stillPixels >= streamPixels) {
                const stillResult = renderSourceToCaptureResult(
                  bitmap,
                  bitmap.width,
                  bitmap.height,
                  opts,
                  true
                );
                if (stillResult) {
                  return stillResult;
                }
              } else if (stillPixels < streamPixels) {
                console.info(
                  `[useCamera] Still photo (${bitmap.width}x${bitmap.height}) is smaller than live stream (${video.videoWidth}x${video.videoHeight}); using higher-res stream frame.`
                );
              }
            } finally {
              bitmap.close();
            }
          }
        } catch (stillErr) {
          stillPhotoFailedDeviceRef.current = activeDeviceKey;
          console.warn('[useCamera] Still-photo capture fallback to live stream frame:', stillErr);
        }
      }
    }

    // 2. Fallback / Stream Mode: Capture full frame directly from live high-res video stream
    const frameReady = () =>
      video.readyState >= 2 &&
      video.videoWidth >= 20 &&
      video.videoHeight >= 20 &&
      !video.ended;

    // takePhoto() or a heartbeat restart can briefly stall/pause the stream — wait up to ~2s for a frame
    if (!frameReady() || video.paused) {
      if (video.paused) {
        try { await video.play(); } catch (e) {}
      }
      const deadline = Date.now() + 2000;
      while (!frameReady() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    if (!frameReady()) {
      console.warn('[useCamera] Camera frame not ready yet (readyState: ' + video.readyState + ', dimensions: ' + video.videoWidth + 'x' + video.videoHeight + ')');
      return null;
    }

    let result = renderSourceToCaptureResult(
      video,
      video.videoWidth,
      video.videoHeight,
      opts,
      false
    );
    if (!result) {
      // Frame may have been blank during a stream hiccup — retry once after a short delay
      await new Promise((r) => setTimeout(r, 300));
      if (frameReady()) {
        result = renderSourceToCaptureResult(video, video.videoWidth, video.videoHeight, opts, false);
      }
    }
    if (!result && streamRef.current && 'ImageCapture' in window) {
      // Last resort: grab a frame straight from the track (bypasses <video> element / GPU readback issues)
      const track = streamRef.current.getVideoTracks()[0];
      if (track && track.readyState === 'live') {
        try {
          const bitmap: ImageBitmap = await new (window as any).ImageCapture(track).grabFrame();
          try {
            result = renderSourceToCaptureResult(bitmap, bitmap.width, bitmap.height, opts, false);
          } finally {
            bitmap.close();
          }
        } catch (e) {
          console.warn('[useCamera] grabFrame fallback failed:', e);
        }
      }
    }
    return result;
  }, [selectedDeviceId, renderSourceToCaptureResult]);

  // Initialize / switch camera when selectedDeviceId changes
  useEffect(() => {
    if (skipNextSelectedEffectRef.current) {
      skipNextSelectedEffectRef.current = false;
      return;
    }
    startCamera(selectedDeviceId || undefined);
  }, [selectedDeviceId, startCamera]);

  // Window visibility, USB hot-plug devicechange, and focus recovery + stream health check
  useEffect(() => {
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        ensureStreamPlaying();
      }
    };

    const handleDeviceChange = async () => {
      const found = await updateDeviceList();
      if ((cameraErrorRef.current || !streamRef.current) && found.length > 0) {
        startCamera(selectedDeviceIdRef.current || undefined);
      }
    };

    // Periodic heartbeat to prevent black screen or frozen camera frames
    const heartbeatTimer = setInterval(() => {
      ensureStreamPlaying();
    }, 2000);

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
      navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
    }

    return () => {
      clearInterval(heartbeatTimer);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      if (navigator.mediaDevices && typeof navigator.mediaDevices.removeEventListener === 'function') {
        navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange);
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
      }
    };
  }, [ensureStreamPlaying, updateDeviceList, startCamera]);

  return {
    videoRef,
    devices,
    selectedDeviceId,
    boxCameraDeviceId,
    bookCameraDeviceId,
    autoSwitchCamera,
    isStreaming,
    cameraError,
    resolution,
    photoMaxResolution,
    lastCaptureInfo,
    resolutionPreset,
    captureMode,
    imageAdjustments,
    hardwareCapabilities,
    hardwareSettings,
    rotation,
    flipHorizontal,
    flipVertical,
    zoomLevel,
    setZoomLevel,
    zoomIn,
    zoomOut,
    resetZoom,
    rotateCamera,
    toggleFlipHorizontal,
    toggleFlipVertical,
    setRotation,
    setFlipHorizontal,
    setFlipVertical,
    resetOrientation,
    hasTorch,
    isTorchOn,
    setBoxCameraDeviceId,
    setBookCameraDeviceId,
    setAutoSwitchCamera,
    setResolutionPreset,
    setCaptureMode,
    setImageAdjustments,
    resetImageAdjustments,
    applyHardwareSetting,
    resetHardwareSettings,
    quickSwitchCamera,
    autoSwitchForStep,
    toggleTorch,
    startCamera,
    switchCamera,
    retryCamera,
    captureSnapshot,
    ensureStreamPlaying
  };
}
