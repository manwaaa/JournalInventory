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
import { calculateSharpnessScore, isImageBlurry, applySharpnessBoost } from '../utils/imageQuality';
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

function getResolutionConstraints(
  preset: string,
  useExact: boolean = false
): { width: { ideal?: number; exact?: number }; height: { ideal?: number; exact?: number } } {
  if (preset === 'max') {
    // Native Max (Auto - Highest) always locks to Full HD 1920x1080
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

  const [devices, setDevices] = useState<CameraDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => {
    return localStorage.getItem('journal_active_camera_id') || '';
  });
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [resolution, setResolution] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [photoMaxResolution, setPhotoMaxResolution] = useState<{ width: number; height: number } | null>(null);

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
  const updateDeviceList = useCallback(async () => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return;
      }
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const videoDevs = allDevices
        .filter((d) => d.kind === 'videoinput')
        .map((d, index) => ({
          deviceId: d.deviceId,
          label: d.label || `Camera ${index + 1}`
        }));

      setDevices(videoDevs);

      if (videoDevs.length > 0) {
        const curBox = boxCameraDeviceIdRef.current;
        const curBook = bookCameraDeviceIdRef.current;
        const curSelected = selectedDeviceIdRef.current;

        // Auto-assign default box camera (Cam 1) and book camera (Cam 2) if not already set
        if (!curBox || !videoDevs.some(d => d.deviceId === curBox)) {
          setBoxCameraDeviceId(videoDevs[0].deviceId);
        }
        if (videoDevs.length > 1) {
          if (!curBook || !videoDevs.some(d => d.deviceId === curBook)) {
            setBookCameraDeviceId(videoDevs[1].deviceId);
          }
        } else if (!curBook) {
          setBookCameraDeviceId(videoDevs[0].deviceId);
        }

        if (!curSelected || !videoDevs.some(d => d.deviceId === curSelected)) {
          setSelectedDeviceId(videoDevs[0].deviceId);
          localStorage.setItem('journal_active_camera_id', videoDevs[0].deviceId);
        }
      }
    } catch (err: any) {
      console.error('Error enumerating cameras:', err);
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

  // Start camera stream with configured resolution preset & hardware capability probing
  const startCamera = useCallback(async (
    deviceId?: string,
    overridePreset?: CameraResolutionPreset,
    skipAutoHwTune: boolean = false
  ) => {
    const requestId = ++activeRequestId.current;
    setCameraError(null);
    setIsTorchOn(false);

    // Stop existing stream
    if (streamRef.current) {
      try {
        streamRef.current.getTracks().forEach((track) => track.stop());
      } catch (e) {}
      streamRef.current = null;
    }

    const preset = overridePreset || resolutionPresetRef.current || 'max';
    const exactResConstraints = getResolutionConstraints(preset, true);
    const idealResConstraints = getResolutionConstraints(preset, false);

    try {
      const devicePart = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } };

      let stream: MediaStream;
      try {
        // 1. Try exact WxH on selected camera first so Chromium doesn't silently downgrade 19.5MP/5.3MP to 1080p
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { ...devicePart, ...exactResConstraints }
        });
      } catch (exactResErr) {
        try {
          // 2. Fallback to ideal WxH on the SAME selected camera
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { ...devicePart, ...idealResConstraints }
          });
        } catch (sameDeviceErr) {
          // 3. Last resort: fallback to default camera if selected deviceId is disconnected/unavailable
          if (deviceId) {
            console.warn(`Exact camera ${deviceId} failed, falling back to default camera...`);
            stream = await navigator.mediaDevices.getUserMedia({
              audio: false,
              video: { ...idealResConstraints }
            });
          } else {
            throw sameDeviceErr;
          }
        }
      }

      // If a newer startCamera request was made while awaiting getUserMedia, discard this stream
      if (requestId !== activeRequestId.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      let videoTrack = stream.getVideoTracks()[0];

      // Inspect capabilities & enforce exact 1920x1080 lock when preset is 'max'
      let rawCaps: any = null;
      try {
        rawCaps = (videoTrack as any)?.getCapabilities?.() || null;
      } catch (e) {}

      if (preset === 'max' && videoTrack) {
        const targetW = NATIVE_MAX_RESOLUTION.width;
        const targetH = NATIVE_MAX_RESOLUTION.height;
        const curSettings = videoTrack.getSettings();
        const canSupportTarget =
          !rawCaps?.width?.max ||
          !rawCaps?.height?.max ||
          (rawCaps.width.max >= targetW && rawCaps.height.max >= targetH);

        if (canSupportTarget && (curSettings.width !== targetW || curSettings.height !== targetH)) {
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
            const devIdToReopen = deviceId || curSettings.deviceId;
            try {
              stream.getTracks().forEach((t) => t.stop());
              let reopened: MediaStream;
              try {
                reopened = await navigator.mediaDevices.getUserMedia({
                  audio: false,
                  video: {
                    ...(devIdToReopen ? { deviceId: { exact: devIdToReopen } } : {}),
                    width: { exact: targetW },
                    height: { exact: targetH }
                  }
                });
              } catch (exactReopenErr) {
                reopened = await navigator.mediaDevices.getUserMedia({
                  audio: false,
                  video: {
                    ...(devIdToReopen ? { deviceId: { exact: devIdToReopen } } : {}),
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
              console.warn('[useCamera] Reopen at 1920x1080 failed:', reopenErr);
            }
          }
        }
      }

      // Restore saved per-device UVC hardware tuning, or apply super-clear defaults for Native Max
      const effectiveDeviceId = deviceId || videoTrack?.getSettings()?.deviceId || '';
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
      if (finalSettings?.width && finalSettings?.height) {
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

      // Probe hardware still-photo capabilities (Windows Camera Photo Pin equivalent)
      setPhotoMaxResolution(null);
      if (videoTrack && 'ImageCapture' in window) {
        try {
          const ic = new (window as any).ImageCapture(videoTrack);
          const photoCaps = await Promise.race([
            ic.getPhotoCapabilities(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))
          ]);
          if (photoCaps?.imageWidth?.max && photoCaps?.imageHeight?.max) {
            setPhotoMaxResolution({
              width: photoCaps.imageWidth.max,
              height: photoCaps.imageHeight.max
            });
          }
        } catch (icErr) {
          // Camera does not support still-photo capabilities; stream mode handles capture cleanly
        }
      }

      await updateDeviceList();
    } catch (err: any) {
      if (requestId !== activeRequestId.current) return;
      if (err.name === 'AbortError' || err.message?.includes('interrupted')) return;

      console.error('Error starting camera stream:', err);
      setIsStreaming(false);
      if (err.name === 'NotAllowedError') {
        setCameraError('Camera access was denied. Please allow camera permissions in your browser.');
      } else {
        setCameraError('Camera is off or not detected. Please plug in or turn on your camera hardware.');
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

  // Switch camera
  const switchCamera = useCallback((newDeviceId: string) => {
    if (!newDeviceId) return;
    setSelectedDeviceId(newDeviceId);
    localStorage.setItem('journal_active_camera_id', newDeviceId);
    startCamera(newDeviceId);
  }, [startCamera]);

  // Ensure camera stream is actively connected and playing on video element (no blackouts)
  const ensureStreamPlaying = useCallback(() => {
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

  // Process a raw video element or full-res ImageBitmap into a watermarked, tuned JPEG
  const renderSourceToCaptureResult = useCallback((
    source: CanvasImageSource,
    srcWidth: number,
    srcHeight: number,
    opts: CaptureOptions,
    usedStillPhoto: boolean
  ): CaptureResult | null => {
    const quality = Math.min(1, Math.max(0.5, opts.quality ?? 1));
    const adj = opts.adjustments || imageAdjustmentsRef.current || SUPER_CLEAR_CAMERA_ADJUSTMENTS;
    const isNativeMax = resolutionPresetRef.current === 'max';

    // When Native Max (Auto - Highest) is active, guarantee output is always 1920x1080 (or 1080x1920 if rotated 90/270)
    const outW = isNativeMax ? NATIVE_MAX_RESOLUTION.width : srcWidth;
    const outH = isNativeMax ? NATIVE_MAX_RESOLUTION.height : srcHeight;

    const canvas = document.createElement('canvas');
    const isSwapped = rotation === 90 || rotation === 270;
    canvas.width = isSwapped ? outH : outW;
    canvas.height = isSwapped ? outW : outH;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // Compute aspect-preserving source crop rect (zero distortion; zero crop when source is already 16:9)
    let sx = 0;
    let sy = 0;
    let sw = srcWidth;
    let sh = srcHeight;
    if (srcWidth !== outW || srcHeight !== outH) {
      const srcAspect = srcWidth / srcHeight;
      const dstAspect = outW / outH;
      if (Math.abs(srcAspect - dstAspect) > 0.01) {
        if (srcAspect > dstAspect) {
          sw = Math.round(srcHeight * dstAspect);
          sx = Math.round((srcWidth - sw) / 2);
        } else {
          sh = Math.round(srcWidth / dstAspect);
          sy = Math.round((srcHeight - sh) / 2);
        }
      }
    }

    // Two-step supersampling if downscaling > 2x (prevents aliasing on high-MP still captures)
    let drawSource: CanvasImageSource = source;
    let drawSx = sx;
    let drawSy = sy;
    let drawSw = sw;
    let drawSh = sh;
    if (sw > outW * 2 && sh > outH * 2) {
      const midCanvas = document.createElement('canvas');
      midCanvas.width = outW * 2;
      midCanvas.height = outH * 2;
      const midCtx = midCanvas.getContext('2d');
      if (midCtx) {
        midCtx.imageSmoothingEnabled = true;
        midCtx.imageSmoothingQuality = 'high';
        midCtx.drawImage(source, sx, sy, sw, sh, 0, 0, midCanvas.width, midCanvas.height);
        drawSource = midCanvas;
        drawSx = 0;
        drawSy = 0;
        drawSw = midCanvas.width;
        drawSh = midCanvas.height;
      }
    }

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

    // Verify frame is not completely black/empty
    try {
      const sample = ctx.getImageData(0, 0, Math.min(canvas.width, 80), Math.min(canvas.height, 80)).data;
      let nonZero = 0;
      for (let i = 0; i < sample.length; i += 4) {
        if (sample[i] > 10 || sample[i + 1] > 10 || sample[i + 2] > 10) {
          nonZero++;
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

    const base64Data = canvas.toDataURL('image/jpeg', quality);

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
    if (!videoRef.current || !isStreaming) return null;
    const video = videoRef.current;

    const opts: CaptureOptions = typeof options === 'number'
      ? { quality: options }
      : (options || { quality: 1 });

    const effectiveMode = opts.captureMode || captureModeRef.current || 'still_photo';

    // 1. Try Hardware Still Photo (ImageCapture.takePhoto) if enabled — matches Windows Camera App still-image pin quality
    if (effectiveMode === 'still_photo' && streamRef.current && 'ImageCapture' in window) {
      const videoTrack = streamRef.current.getVideoTracks()[0];
      if (videoTrack && videoTrack.readyState === 'live') {
        try {
          const imageCapture = new (window as any).ImageCapture(videoTrack);
          const photoSettings: Record<string, number> = {};

          const preset = resolutionPresetRef.current;
          const maxPhoto = photoMaxResolutionRef.current;
          if (preset === 'max') {
            photoSettings.imageWidth = maxPhoto
              ? Math.min(NATIVE_MAX_RESOLUTION.width, maxPhoto.width)
              : NATIVE_MAX_RESOLUTION.width;
            photoSettings.imageHeight = maxPhoto
              ? Math.min(NATIVE_MAX_RESOLUTION.height, maxPhoto.height)
              : NATIVE_MAX_RESOLUTION.height;
          } else {
            const presetObj = CAMERA_RESOLUTION_PRESETS.find((p) => p.id === preset);
            if (presetObj && maxPhoto) {
              photoSettings.imageWidth = Math.min(presetObj.width, maxPhoto.width);
              photoSettings.imageHeight = Math.min(presetObj.height, maxPhoto.height);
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
              const targetAspect = NATIVE_MAX_RESOLUTION.width / NATIVE_MAX_RESOLUTION.height;
              const stillAspect = bitmap.height > 0 ? bitmap.width / bitmap.height : 0;
              const isStream1080p =
                video.videoWidth === NATIVE_MAX_RESOLUTION.width &&
                video.videoHeight === NATIVE_MAX_RESOLUTION.height;
              const isStillMatching16x9 = Math.abs(stillAspect - targetAspect) < 0.06;

              // For Native Max (1920x1080), only prefer still photo if it preserves 16:9 framing and >= stream resolution
              const shouldUseStill =
                bitmap.width >= 20 &&
                bitmap.height >= 20 &&
                stillPixels >= streamPixels &&
                (preset !== 'max' || !isStream1080p || isStillMatching16x9);

              if (shouldUseStill) {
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
              } else {
                console.info(
                  `[useCamera] Still photo (${bitmap.width}x${bitmap.height}) bypassed in favor of locked 1920x1080 live stream (${video.videoWidth}x${video.videoHeight}).`
                );
              }
            } finally {
              bitmap.close();
            }
          }
        } catch (stillErr) {
          console.warn('[useCamera] Still-photo capture fallback to live stream frame:', stillErr);
        }
      }
    }

    // 2. Fallback / Stream Mode: Capture full frame directly from live high-res video stream
    if (
      video.readyState < 2 ||
      !video.videoWidth ||
      !video.videoHeight ||
      video.videoWidth < 20 ||
      video.videoHeight < 20 ||
      video.paused ||
      video.ended
    ) {
      console.warn('[useCamera] Camera frame not ready yet (readyState: ' + video.readyState + ', dimensions: ' + video.videoWidth + 'x' + video.videoHeight + ')');
      return null;
    }

    return renderSourceToCaptureResult(
      video,
      video.videoWidth,
      video.videoHeight,
      opts,
      false
    );
  }, [isStreaming, renderSourceToCaptureResult]);

  // Initialize / switch camera when selectedDeviceId changes
  useEffect(() => {
    startCamera(selectedDeviceId);
  }, [selectedDeviceId, startCamera]);

  // Window visibility and focus recovery + stream health check
  useEffect(() => {
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        ensureStreamPlaying();
      }
    };

    // Periodic heartbeat to prevent black screen or frozen camera frames
    const heartbeatTimer = setInterval(() => {
      ensureStreamPlaying();
    }, 2000);

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      clearInterval(heartbeatTimer);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
      }
    };
  }, [ensureStreamPlaying]);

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
    resolutionPreset,
    captureMode,
    imageAdjustments,
    hardwareCapabilities,
    hardwareSettings,
    rotation,
    flipHorizontal,
    flipVertical,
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
    captureSnapshot,
    ensureStreamPlaying
  };
}
