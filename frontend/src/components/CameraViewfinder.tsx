import React, { useState, useEffect, useRef } from 'react';
import { Camera, CameraOff, RefreshCw, AlertCircle, Zap, ZapOff, ArrowRight, Package, ArrowLeftRight, Check, CheckCircle2, RotateCcw, RotateCw, FlipHorizontal, FlipVertical, SlidersHorizontal, X, Sparkles, ZoomIn, ZoomOut } from 'lucide-react';
import {
  CameraDevice,
  CaptureStep,
  SHOT_DEFINITIONS,
  StationRole,
  CameraResolutionPreset,
  CameraCaptureMode,
  CAMERA_RESOLUTION_PRESETS,
  NATIVE_MAX_RESOLUTION,
  CameraHardwareCapabilities,
  CameraHardwareSettings,
  CameraImageAdjustments,
  SUPER_CLEAR_CAMERA_ADJUSTMENTS
} from '../types';
import { detectPillarboxCrop } from '../utils/imageQuality';

interface CameraViewfinderProps {
  videoRef: React.RefObject<HTMLVideoElement>;
  isStreaming: boolean;
  cameraError: string | null;
  devices: CameraDevice[];
  selectedDeviceId: string;
  boxCameraDeviceId?: string;
  bookCameraDeviceId?: string;
  autoSwitchCamera?: boolean;
  onSwitchCamera: (deviceId: string) => void;
  onQuickSwitchCamera?: () => void;
  onToggleAutoSwitch?: () => void;
  onCapture: () => void;
  onRetakeShot?: (shotNumber: number) => void;
  onCancelRetake?: () => void;
  canUndo?: boolean;
  onUndo?: () => void;
  undoLabel?: string;
  currentStep: CaptureStep;
  resolution: { width: number; height: number };
  isCapturing: boolean;
  stationRole?: StationRole;
  isBoxLevelDone?: boolean;
  hasBoxShots?: boolean;
  shots?: Record<number, any>;
  onNextJournal?: () => void;
  hasTorch?: boolean;
  isTorchOn?: boolean;
  onToggleTorch?: () => void;
  rotation?: number;
  flipHorizontal?: boolean;
  flipVertical?: boolean;
  zoomLevel?: number;
  onZoomChange?: (zoom: number) => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onResetZoom?: () => void;
  onRotate?: () => void;
  onToggleFlipH?: () => void;
  onToggleFlipV?: () => void;
  onResetOrientation?: () => void;
  onEnsureStream?: () => void;
  onRetryCamera?: () => void;
  photoMaxResolution?: { width: number; height: number } | null;
  lastCaptureInfo?: { width: number; height: number; usedStillPhoto: boolean } | null;
  resolutionPreset?: CameraResolutionPreset;
  captureMode?: CameraCaptureMode;
  imageQuality?: number;
  imageAdjustments?: CameraImageAdjustments;
  hardwareCapabilities?: CameraHardwareCapabilities;
  hardwareSettings?: CameraHardwareSettings;
  onResolutionPresetChange?: (preset: CameraResolutionPreset) => void;
  onCaptureModeChange?: (mode: CameraCaptureMode) => void;
  onImageQualityChange?: (quality: number) => void;
  onImageAdjustmentsChange?: (next: Partial<CameraImageAdjustments>) => void;
  onResetImageAdjustments?: () => void;
  onApplyHardwareSetting?: (key: keyof CameraHardwareSettings, value: number | string) => Promise<boolean>;
  onResetHardwareSettings?: () => Promise<void>;
  czurPedalConnected?: boolean;
  externalFlashTick?: number;
}

export const CameraViewfinder: React.FC<CameraViewfinderProps> = ({
  videoRef,
  isStreaming,
  cameraError,
  devices,
  selectedDeviceId,
  boxCameraDeviceId,
  bookCameraDeviceId,
  autoSwitchCamera = true,
  onSwitchCamera,
  onQuickSwitchCamera,
  onToggleAutoSwitch,
  onCapture,
  onRetakeShot,
  onCancelRetake,
  canUndo = false,
  onUndo,
  undoLabel,
  currentStep,
  resolution,
  isCapturing,
  stationRole = 'book_level',
  isBoxLevelDone = false,
  hasBoxShots = false,
  shots,
  onNextJournal,
  hasTorch = false,
  isTorchOn = false,
  onToggleTorch,
  rotation = 0,
  flipHorizontal = false,
  flipVertical = false,
  zoomLevel = 1,
  onZoomChange,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onRotate,
  onToggleFlipH,
  onToggleFlipV,
  onResetOrientation,
  onEnsureStream,
  onRetryCamera,
  photoMaxResolution = null,
  lastCaptureInfo = null,
  resolutionPreset = 'max',
  captureMode = 'still_photo',
  imageQuality = 1,
  imageAdjustments = SUPER_CLEAR_CAMERA_ADJUSTMENTS,
  hardwareCapabilities = {},
  hardwareSettings = {},
  onResolutionPresetChange,
  onCaptureModeChange,
  onImageQualityChange,
  onImageAdjustmentsChange,
  onResetImageAdjustments,
  onApplyHardwareSetting,
  onResetHardwareSettings,
  czurPedalConnected = false,
  externalFlashTick = 0
}) => {
  const [triggerFlash, setTriggerFlash] = useState<boolean>(false);
  const [showQualityPanel, setShowQualityPanel] = useState<boolean>(false);
  const [pillarboxScale, setPillarboxScale] = useState<number>(1);
  const pillarboxCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pillarboxEdgeLitCountRef = useRef<number>(0);

  // Continuously detect & crop baked-in black side bars (e.g., CZUR 04fc:6333 4:3-in-16:9 frames)
  useEffect(() => {
    if (!isStreaming) {
      setPillarboxScale(1);
      pillarboxEdgeLitCountRef.current = 0;
      return;
    }

    const probeFrame = () => {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth < 64 || video.videoHeight < 64) {
        return;
      }
      if (!pillarboxCanvasRef.current) {
        pillarboxCanvasRef.current = document.createElement('canvas');
      }
      const res = detectPillarboxCrop(
        video,
        video.videoWidth,
        video.videoHeight,
        pillarboxCanvasRef.current
      );
      if (res.hasBars) {
        pillarboxEdgeLitCountRef.current = 0;
        setPillarboxScale((prev) => (Math.abs(prev - res.scale) > 0.02 ? res.scale : prev));
      } else if (res.edgeLit) {
        pillarboxEdgeLitCountRef.current += 1;
        if (pillarboxEdgeLitCountRef.current >= 2) {
          setPillarboxScale((prev) => (prev !== 1 ? 1 : prev));
        }
      }
    };

    const initialTimer = setTimeout(probeFrame, 250);
    const interval = setInterval(probeFrame, 900);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [isStreaming, selectedDeviceId, resolution.width, resolution.height, resolutionPreset, videoRef]);

  // Trigger visual shutter flash when hardware foot pedal captures a photo
  useEffect(() => {
    if (externalFlashTick > 0) {
      setTriggerFlash(true);
      const timer = setTimeout(() => setTriggerFlash(false), 350);
      return () => clearTimeout(timer);
    }
  }, [externalFlashTick]);

  // When viewfinder mounts or becomes visible, verify video stream is playing
  useEffect(() => {
    const video = videoRef.current;
    if (video && video.paused && video.srcObject) {
      video.play().catch(() => {});
    }
  }, [videoRef]);

  // Keyboard shortcut listener for 'C' (swap cameras) and '+' / '-' / '0' (zoom in / out / reset)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if ((e.key === 'c' || e.key === 'C') && devices.length > 1 && onQuickSwitchCamera) {
        e.preventDefault();
        onQuickSwitchCamera();
      } else if ((e.key === '+' || e.key === '=') && !e.ctrlKey && !e.metaKey && onZoomIn) {
        e.preventDefault();
        onZoomIn();
      } else if ((e.key === '-' || e.key === '_') && !e.ctrlKey && !e.metaKey && onZoomOut) {
        e.preventDefault();
        onZoomOut();
      } else if (e.key === '0' && !e.ctrlKey && !e.metaKey && zoomLevel > 1 && onResetZoom) {
        e.preventDefault();
        onResetZoom();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [devices.length, onQuickSwitchCamera, onZoomIn, onZoomOut, onResetZoom, zoomLevel]);

  const handleCaptureClick = () => {
    if (isCapturing || !isStreaming) return;
    setTriggerFlash(true);
    setTimeout(() => setTriggerFlash(false), 350);
    onCapture();
  };

  const isStepCaptureActive = currentStep.startsWith('CAPTURE_SHOT_');
  const shotNum = isStepCaptureActive ? parseInt(currentStep.replace('CAPTURE_SHOT_', ''), 10) : 1;
  const currentDef = SHOT_DEFINITIONS.find(d => d.shotNumber === shotNum) || SHOT_DEFINITIONS[0];
  const isRetaking = isStepCaptureActive && Boolean(shots?.[shotNum]);

  const isCameraUnavailable = Boolean(cameraError) || (!isStreaming && devices.length === 0);
  const errorMessage = cameraError || 'Camera is off or not detected. Please plug in or turn on your camera hardware.';

  const isBoxStationFinished =
    stationRole === 'box_level' &&
    isBoxLevelDone &&
    !isRetaking &&
    currentStep !== 'CAPTURE_SHOT_1' &&
    currentStep !== 'CAPTURE_SHOT_2';

  const getCameraLabel = (device: CameraDevice) => {
    let roleTag = '';
    if (device.deviceId === boxCameraDeviceId && device.deviceId === bookCameraDeviceId) {
      roleTag = ' (All Shots)';
    } else if (device.deviceId === boxCameraDeviceId) {
      roleTag = ' 📦 [Box Cam 1-2]';
    } else if (device.deviceId === bookCameraDeviceId) {
      roleTag = ' 📖 [Book Cam 3-7]';
    }
    return `${device.label}${roleTag}`;
  };

  return (
    <div className={`relative w-full rounded-2xl overflow-hidden white-card shadow-lg bg-slate-950 transition-all duration-300 ${
      isRetaking ? 'border-2 border-amber-500 ring-4 ring-amber-400/60 shadow-2xl shadow-amber-500/25' : ''
    }`}>
      
      {/* Top Floating Controls Bar */}
      <div className="absolute top-3 left-3 right-3 z-30 flex flex-wrap items-center justify-between gap-2 pointer-events-auto">
        
        {/* Left: Camera Selector & Dual Camera Quick Switch */}
        <div className="flex items-center space-x-1.5 sm:space-x-2">
          {devices.length > 1 ? (
            <>
              <select
                value={selectedDeviceId}
                onChange={(e) => onSwitchCamera(e.target.value)}
                className="bg-black/80 backdrop-blur-md text-white text-xs rounded-xl px-3 py-1.5 border border-white/20 outline-none focus:ring-2 focus:ring-brand-500 cursor-pointer max-w-[180px] sm:max-w-[240px] truncate"
                title="Select Active Camera"
              >
                {devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId} className="bg-slate-900 text-white">
                    {getCameraLabel(d)}
                  </option>
                ))}
              </select>

              {/* 1-Click Quick Camera Swap Button */}
              {onQuickSwitchCamera && (
                <button
                  type="button"
                  onClick={onQuickSwitchCamera}
                  title="Swap between Camera 1 & Camera 2 (or press 'C' key)"
                  className="bg-brand-600/90 hover:bg-brand-500 text-white text-[11px] font-bold px-2.5 py-1.5 rounded-xl border border-brand-400/40 shadow-sm backdrop-blur-md flex items-center space-x-1 transition-all active:scale-95 cursor-pointer"
                >
                  <ArrowLeftRight className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Swap (C)</span>
                </button>
              )}

              {/* Auto-Switch Toggle Badge */}
              {onToggleAutoSwitch && (
                <button
                  type="button"
                  onClick={onToggleAutoSwitch}
                  title={autoSwitchCamera ? "Auto-switching is active (Box Cam for 1-2, Book Cam for 3-7). Click to toggle." : "Auto-switching is OFF. Click to turn ON."}
                  className={`text-[10px] font-bold px-2.5 py-1.5 rounded-xl border backdrop-blur-md transition-all cursor-pointer ${
                    autoSwitchCamera
                      ? 'bg-emerald-600/80 hover:bg-emerald-500 text-white border-emerald-400/40'
                      : 'bg-black/70 hover:bg-black/90 text-slate-400 border-white/10'
                  }`}
                >
                  <span className="hidden sm:inline">Auto-Cam: </span>
                  <span>{autoSwitchCamera ? 'ON' : 'OFF'}</span>
                </button>
              )}
            </>
          ) : devices.length === 1 ? (
            <div className="bg-black/70 backdrop-blur-md text-white text-xs px-3 py-1.5 rounded-xl border border-white/20 flex items-center space-x-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
              <span className="font-semibold">{devices[0]?.label || 'Live Camera'}</span>
            </div>
          ) : (
            <div className="bg-red-950/80 backdrop-blur-md text-red-300 text-xs px-3 py-1.5 rounded-xl border border-red-500/40 flex items-center space-x-1.5">
              <span className="w-2 h-2 rounded-full bg-red-500"></span>
              <span className="font-semibold">No Camera</span>
            </div>
          )}
        </div>

        {/* Right: Station Role Badge, Zoom, Orientation Controls & Flashlight */}
        <div className="flex items-center space-x-1.5 sm:space-x-2">
          {/* Zoom Out / Level / Zoom In Controls */}
          {(onZoomIn || onZoomOut) && (
            <div className="flex items-center rounded-xl border border-white/20 bg-black/75 backdrop-blur-md overflow-hidden shadow-sm">
              <button
                type="button"
                onClick={onZoomOut}
                disabled={zoomLevel <= 1}
                title="Zoom Out (- key or scroll down)"
                className="px-2 py-1.5 text-slate-200 hover:bg-white/15 disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  if (zoomLevel > 1 && onResetZoom) onResetZoom();
                }}
                title={zoomLevel > 1 ? 'Click to reset zoom to 1.0x (0 key)' : 'Current camera zoom level'}
                className={`px-2 py-1.5 text-[11px] font-mono font-bold border-x border-white/15 transition-colors ${
                  zoomLevel > 1
                    ? 'bg-amber-500 text-slate-950 hover:bg-amber-400 cursor-pointer'
                    : 'text-slate-200 cursor-default'
                }`}
              >
                {zoomLevel.toFixed(zoomLevel % 1 === 0 ? 1 : 2).replace(/0$/, '')}×
              </button>
              <button
                type="button"
                onClick={onZoomIn}
                disabled={zoomLevel >= 4}
                title="Zoom In (+ key or scroll up)"
                className="px-2 py-1.5 text-slate-200 hover:bg-white/15 disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Rotate 90° Button */}
          {onRotate && (
            <button
              type="button"
              onClick={onRotate}
              title={`Rotate Camera 90° - Current: ${rotation}°`}
              className={`px-2.5 py-1.5 rounded-xl border backdrop-blur-md text-[11px] font-bold flex items-center space-x-1 transition-all active:scale-95 cursor-pointer ${
                rotation > 0
                  ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 border-amber-300 shadow-md shadow-amber-500/20'
                  : 'bg-black/70 hover:bg-black/90 text-slate-200 border-white/20'
              }`}
            >
              <RotateCw className="w-3.5 h-3.5" />
              <span>{rotation > 0 ? `${rotation}°` : 'Rotate'}</span>
            </button>
          )}

          {/* Flip Horizontal / Mirror Button */}
          {onToggleFlipH && (
            <button
              type="button"
              onClick={onToggleFlipH}
              title={`Flip Camera Horizontally / Mirror - Current: ${flipHorizontal ? 'ON' : 'OFF'}`}
              className={`px-2.5 py-1.5 rounded-xl border backdrop-blur-md text-[11px] font-bold flex items-center space-x-1 transition-all active:scale-95 cursor-pointer ${
                flipHorizontal
                  ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 border-amber-300 shadow-md shadow-amber-500/20'
                  : 'bg-black/70 hover:bg-black/90 text-slate-200 border-white/20'
              }`}
            >
              <FlipHorizontal className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Flip</span>
            </button>
          )}

          {/* Reset Orientation Button */}
          {(rotation > 0 || flipHorizontal || flipVertical) && onResetOrientation && (
            <button
              type="button"
              onClick={onResetOrientation}
              title="Reset camera rotation and flip to standard (0°)"
              className="px-2 py-1.5 rounded-xl border backdrop-blur-md text-[10px] font-bold bg-black/70 hover:bg-black/90 text-amber-300 border-amber-400/40 transition-all active:scale-95 cursor-pointer"
            >
              <span>Reset</span>
            </button>
          )}

          {isRetaking && (
            <span className="bg-amber-500 text-slate-950 text-[11px] font-black px-2.5 py-1 rounded-lg shadow-md border border-amber-300 animate-pulse flex items-center space-x-1">
              <RotateCcw className="w-3 h-3 animate-spin" />
              <span>RETAKING</span>
            </span>
          )}

          {stationRole === 'box_level' && (
            <span className="bg-brand-600/90 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg shadow-sm border border-brand-400/40">
              📦 PC 1 (Box Only 1-2)
            </span>
          )}
          {stationRole === 'book_level' && (
            <span className="bg-brand-600/90 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg shadow-sm border border-brand-400/40">
              📖 PC 2 (Book Only 3-7)
            </span>
          )}
          {stationRole === 'all_in_one' && (
            <span className="bg-brand-600/90 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg shadow-sm border border-brand-400/40">
              ⚡ Full Station (1-7)
            </span>
          )}
          {stationRole === 'box_spine' && (
            <span className="bg-brand-600/90 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg shadow-sm border border-brand-400/40">
              📦🔖 Box+Spine (1,2,4)
            </span>
          )}

          {resolution.width > 0 && (
            <button
              type="button"
              onClick={() => setShowQualityPanel((prev) => !prev)}
              title="Adjust camera resolution, hardware focus/sharpness, and image quality"
              className={`backdrop-blur-md text-[11px] font-mono px-2.5 py-1.5 rounded-xl border flex items-center space-x-1.5 transition-all active:scale-95 cursor-pointer ${
                showQualityPanel
                  ? 'bg-brand-600 text-white border-brand-400 shadow-md shadow-brand-500/30'
                  : 'bg-black/75 hover:bg-black/95 text-slate-100 border-white/20'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-brand-300" />
              <span className="hidden sm:inline font-sans font-bold">Quality</span>
              <span className="text-slate-300 hidden md:inline">
                {resolutionPreset === 'max'
                  ? `${NATIVE_MAX_RESOLUTION.width}×${NATIVE_MAX_RESOLUTION.height}`
                  : photoMaxResolution &&
                    captureMode === 'still_photo' &&
                    photoMaxResolution.width * photoMaxResolution.height > resolution.width * resolution.height
                  ? `${photoMaxResolution.width}×${photoMaxResolution.height} Still`
                  : `${resolution.width}×${resolution.height}`}{' '}
                • {Math.round(imageQuality * 100)}%
              </span>
            </button>
          )}

          {resolution.width === 0 && (
            <button
              type="button"
              onClick={() => setShowQualityPanel((prev) => !prev)}
              title="Open camera quality & resolution tuning"
              className={`backdrop-blur-md text-[11px] font-bold px-2.5 py-1.5 rounded-xl border flex items-center space-x-1.5 transition-all active:scale-95 cursor-pointer ${
                showQualityPanel
                  ? 'bg-brand-600 text-white border-brand-400'
                  : 'bg-black/75 hover:bg-black/95 text-slate-100 border-white/20'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Quality</span>
            </button>
          )}

          {/* Flashlight / Torch Toggle (Mobile) */}
          {hasTorch && onToggleTorch && (
            <button
              onClick={onToggleTorch}
              title={isTorchOn ? "Turn off flashlight" : "Turn on flashlight"}
              className={`p-1.5 rounded-xl border backdrop-blur-md transition-colors ${
                isTorchOn 
                  ? 'bg-amber-400/90 text-slate-900 border-amber-300 shadow-md shadow-amber-400/30' 
                  : 'bg-black/70 text-white border-white/20 hover:bg-black/90'
              }`}
            >
              {isTorchOn ? <Zap className="w-4 h-4 fill-current" /> : <ZapOff className="w-4 h-4 text-slate-400" />}
            </button>
          )}
        </div>
      </div>

      {/* Video Viewport */}
      <div
        className="relative aspect-[4/3] sm:aspect-[16/10] md:aspect-[16/9] w-full flex items-center justify-center bg-black overflow-hidden"
        onWheel={(e) => {
          if (showQualityPanel || isCameraUnavailable || !onZoomChange) return;
          if (Math.abs(e.deltaY) < 4) return;
          e.preventDefault();
          const step = e.deltaY < 0 ? 0.25 : -0.25;
          onZoomChange(zoomLevel + step);
        }}
      >
        
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          style={{
            transform: `rotate(${rotation}deg) scale(${
              (rotation === 90 || rotation === 270
                ? (resolution.width > 0 && resolution.height > 0 ? resolution.height / resolution.width : 9 / 16)
                : pillarboxScale) * zoomLevel
            }) scaleX(${flipHorizontal ? -1 : 1}) scaleY(${flipVertical ? -1 : 1})`,
            transformOrigin: 'center center',
            filter:
              imageAdjustments.brightness !== 100 ||
              imageAdjustments.contrast !== 100 ||
              imageAdjustments.saturation !== 100
                ? `brightness(${imageAdjustments.brightness}%) contrast(${imageAdjustments.contrast}%) saturate(${imageAdjustments.saturation}%)`
                : undefined
          }}
          className={`w-full h-full ${
            rotation === 90 || rotation === 270 ? 'object-contain' : 'object-cover'
          } transition-transform duration-300 ease-out ${
            isCameraUnavailable ? 'opacity-0' : 'opacity-100'
          }`}
        />

        {/* Live Camera Quality & Hardware Tuning Panel */}
        {showQualityPanel && (() => {
          const hasHardwareControls = Boolean(
            hardwareCapabilities.sharpness ||
            hardwareCapabilities.brightness ||
            hardwareCapabilities.contrast ||
            hardwareCapabilities.saturation ||
            hardwareCapabilities.focusMode ||
            hardwareCapabilities.focusDistance ||
            hardwareCapabilities.exposureMode ||
            hardwareCapabilities.exposureTime ||
            hardwareCapabilities.exposureCompensation ||
            hardwareCapabilities.whiteBalanceMode ||
            hardwareCapabilities.colorTemperature ||
            hardwareCapabilities.zoom
          );

          const isTunedSoftware =
            imageAdjustments.brightness !== 100 ||
            imageAdjustments.contrast !== 100 ||
            imageAdjustments.saturation !== 100 ||
            imageAdjustments.sharpness !== 0;

          return (
            <div
              className="absolute top-14 right-3 bottom-3 w-72 sm:w-80 bg-slate-950/92 backdrop-blur-md border border-white/20 rounded-2xl shadow-2xl z-40 flex flex-col text-white overflow-hidden animate-fade-in"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Panel Header */}
              <div className="px-3.5 py-2.5 border-b border-white/15 flex items-center justify-between bg-white/5 shrink-0">
                <div className="flex items-center space-x-2">
                  <SlidersHorizontal className="w-4 h-4 text-brand-400" />
                  <div>
                    <h4 className="text-xs font-extrabold tracking-tight text-white">Camera Quality &amp; Tuning</h4>
                    <p className="text-[10px] text-slate-400 font-mono">
                      Stream: {resolution.width > 0 ? `${resolution.width}×${resolution.height}` : 'Detecting...'}
                      {photoMaxResolution ? ` • Still: ${photoMaxResolution.width}×${photoMaxResolution.height}` : ''}
                    </p>
                    {lastCaptureInfo && (
                      <p className="text-[10px] text-emerald-400 font-mono">
                        Last Shot: {lastCaptureInfo.width}×{lastCaptureInfo.height} ({lastCaptureInfo.usedStillPhoto ? 'Still Pin' : 'Stream'})
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowQualityPanel(false)}
                  className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                  title="Close tuning panel"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Scrollable Controls */}
              <div className="p-3.5 space-y-3.5 overflow-y-auto flex-1 text-xs">
                {/* Quick 1-Click Presets */}
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={async () => {
                      if (onResolutionPresetChange) onResolutionPresetChange('max');
                      if (onCaptureModeChange) onCaptureModeChange('still_photo');
                      if (onImageQualityChange) onImageQualityChange(1);
                      if (onImageAdjustmentsChange) {
                        onImageAdjustmentsChange({
                          brightness: 102,
                          contrast: 108,
                          saturation: 102,
                          sharpness: 50
                        });
                      }
                      if (onApplyHardwareSetting) {
                        if (hardwareCapabilities.focusMode?.includes('continuous')) {
                          await onApplyHardwareSetting('focusMode', 'continuous');
                        }
                        if (hardwareCapabilities.sharpness) {
                          const targetSharp = Math.round(
                            hardwareCapabilities.sharpness.min +
                              (hardwareCapabilities.sharpness.max - hardwareCapabilities.sharpness.min) * 0.75
                          );
                          await onApplyHardwareSetting('sharpness', targetSharp);
                        }
                      }
                    }}
                    className="px-2.5 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-[11px] flex items-center justify-center space-x-1 shadow-md cursor-pointer"
                    title="Locks true max native sensor resolution, 100% JPEG, and crisp book text sharpness"
                  >
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    <span>Crystal Clear</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (onResolutionPresetChange) onResolutionPresetChange('max');
                      if (onCaptureModeChange) onCaptureModeChange('still_photo');
                      if (onImageQualityChange) onImageQualityChange(1);
                      if (onResetImageAdjustments) onResetImageAdjustments();
                      if (onResetHardwareSettings) onResetHardwareSettings();
                    }}
                    className="px-2.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-slate-200 border border-white/15 font-bold text-[11px] cursor-pointer"
                    title="Keep max native sensor resolution and reset image tuning back to natural raw output"
                  >
                    Natural Raw
                  </button>
                </div>

                {/* Alert if camera stream is not locked to 1920x1080 when Native Max is selected */}
                {resolution.width > 0 &&
                  (resolution.width !== NATIVE_MAX_RESOLUTION.width || resolution.height !== NATIVE_MAX_RESOLUTION.height) &&
                  (resolutionPreset === 'max' ||
                    (hardwareCapabilities.width?.max && hardwareCapabilities.width.max >= NATIVE_MAX_RESOLUTION.width)) &&
                  onResolutionPresetChange && (
                    <div className="p-2 rounded-xl bg-amber-500/15 border border-amber-400/40 flex items-center justify-between gap-2 text-[10px] text-amber-200">
                      <span>
                        {resolutionPreset === 'max'
                          ? `Stream ${resolution.width}×${resolution.height} (Output locked 1920×1080)`
                          : `Not at Full HD 1920×1080`}
                      </span>
                      <button
                        type="button"
                        onClick={() => onResolutionPresetChange('max')}
                        className="px-2 py-0.5 rounded bg-amber-400 text-slate-950 font-extrabold shrink-0 cursor-pointer"
                      >
                        Lock 1080p
                      </button>
                    </div>
                  )}

                {/* 1. Resolution Preset */}
                {onResolutionPresetChange && (
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-200 flex items-center justify-between">
                      <span>Sensor Resolution</span>
                      {resolutionPreset === 'max' ? (
                        <span className="text-[10px] font-mono text-emerald-400">
                          Locked: {NATIVE_MAX_RESOLUTION.width}×{NATIVE_MAX_RESOLUTION.height}
                        </span>
                      ) : (
                        hardwareCapabilities.width?.max &&
                        hardwareCapabilities.height?.max && (
                          <span className="text-[10px] font-mono text-emerald-400">
                            Max: {hardwareCapabilities.width.max}×{hardwareCapabilities.height.max}
                          </span>
                        )
                      )}
                    </label>
                    <select
                      value={resolutionPreset}
                      onChange={(e) => onResolutionPresetChange(e.target.value as CameraResolutionPreset)}
                      className="w-full bg-slate-900 border border-white/20 rounded-xl px-2.5 py-1.5 text-xs text-white outline-none focus:ring-2 focus:ring-brand-500 cursor-pointer"
                    >
                      {CAMERA_RESOLUTION_PRESETS.filter((opt) => {
                        if (opt.id === 'max' || opt.id === resolutionPreset) return true;
                        const maxW = hardwareCapabilities.width?.max;
                        const maxH = hardwareCapabilities.height?.max;
                        if (maxW && maxH) {
                          return opt.width <= maxW && opt.height <= maxH;
                        }
                        return true;
                      }).map((opt) => (
                        <option key={opt.id} value={opt.id} className="bg-slate-900 text-white">
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* 2. Capture Mode */}
                {onCaptureModeChange && (
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-200 block">
                      Capture Engine
                    </label>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => onCaptureModeChange('still_photo')}
                        className={`px-2 py-1.5 rounded-lg text-[11px] font-bold border transition-all cursor-pointer ${
                          captureMode === 'still_photo'
                            ? 'bg-brand-600 text-white border-brand-400 shadow-sm'
                            : 'bg-white/5 text-slate-300 border-white/15 hover:bg-white/10'
                        }`}
                        title="Uses camera hardware still-photo pin (matches Windows Camera App)"
                      >
                        HD Still Photo
                      </button>
                      <button
                        type="button"
                        onClick={() => onCaptureModeChange('stream')}
                        className={`px-2 py-1.5 rounded-lg text-[11px] font-bold border transition-all cursor-pointer ${
                          captureMode === 'stream'
                            ? 'bg-brand-600 text-white border-brand-400 shadow-sm'
                            : 'bg-white/5 text-slate-300 border-white/15 hover:bg-white/10'
                        }`}
                        title="Captures directly from live video feed"
                      >
                        Live Stream
                      </button>
                    </div>
                    <p className="text-[10px] text-slate-400">
                      {captureMode === 'still_photo'
                        ? 'Uses full-sensor still capture (like Windows Camera app), with auto stream fallback.'
                        : 'Instant capture directly from live video frame.'}
                    </p>
                  </div>
                )}

                {/* 3. Saved JPEG Quality */}
                {onImageQualityChange && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-bold text-slate-200">Saved JPEG Quality</span>
                      <span className="font-mono font-bold text-brand-300">
                        {Math.round(imageQuality * 100)}%{imageQuality >= 0.99 ? ' (Max)' : ''}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={70}
                      max={100}
                      step={1}
                      value={Math.round(imageQuality * 100)}
                      onChange={(e) => onImageQualityChange(Number(e.target.value) / 100)}
                      className="w-full accent-brand-500 cursor-pointer"
                    />
                  </div>
                )}

                {/* 4. Hardware UVC Camera Driver Controls (CZUR / USB Camera) */}
                {hasHardwareControls && onApplyHardwareSetting && (
                  <div className="pt-2.5 border-t border-white/15 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-extrabold uppercase tracking-wider text-emerald-400">
                        Camera Hardware (UVC)
                      </span>
                      {onResetHardwareSettings && (
                        <button
                          type="button"
                          onClick={onResetHardwareSettings}
                          className="text-[10px] font-semibold text-slate-300 hover:text-white underline cursor-pointer"
                        >
                          Reset Cam
                        </button>
                      )}
                    </div>

                    {hardwareCapabilities.focusMode && hardwareCapabilities.focusMode.length > 0 && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-300">Focus Mode</span>
                        <div className="flex gap-1">
                          {hardwareCapabilities.focusMode.map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => onApplyHardwareSetting('focusMode', mode)}
                              className={`px-2 py-0.5 rounded text-[10px] font-bold border capitalize cursor-pointer ${
                                hardwareSettings.focusMode === mode
                                  ? 'bg-emerald-600 text-white border-emerald-400'
                                  : 'bg-white/5 text-slate-300 border-white/15 hover:bg-white/10'
                              }`}
                            >
                              {mode === 'continuous' ? 'Auto' : mode}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {hardwareCapabilities.focusDistance && (
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">Focus Distance</span>
                          <span className="font-mono text-slate-400">{hardwareSettings.focusDistance ?? '-'}</span>
                        </div>
                        <input
                          type="range"
                          min={hardwareCapabilities.focusDistance.min}
                          max={hardwareCapabilities.focusDistance.max}
                          step={hardwareCapabilities.focusDistance.step}
                          value={hardwareSettings.focusDistance ?? hardwareCapabilities.focusDistance.min}
                          onChange={(e) => {
                            if (hardwareCapabilities.focusMode?.includes('manual') && hardwareSettings.focusMode !== 'manual') {
                              onApplyHardwareSetting('focusMode', 'manual');
                            }
                            onApplyHardwareSetting('focusDistance', Number(e.target.value));
                          }}
                          className="w-full accent-emerald-400 cursor-pointer"
                        />
                      </div>
                    )}

                    {hardwareCapabilities.sharpness && (
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">HW Sharpness</span>
                          <span className="font-mono text-slate-400">{hardwareSettings.sharpness ?? '-'}</span>
                        </div>
                        <input
                          type="range"
                          min={hardwareCapabilities.sharpness.min}
                          max={hardwareCapabilities.sharpness.max}
                          step={hardwareCapabilities.sharpness.step}
                          value={hardwareSettings.sharpness ?? hardwareCapabilities.sharpness.min}
                          onChange={(e) => onApplyHardwareSetting('sharpness', Number(e.target.value))}
                          className="w-full accent-emerald-400 cursor-pointer"
                        />
                      </div>
                    )}

                    {hardwareCapabilities.brightness && (
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">HW Brightness</span>
                          <span className="font-mono text-slate-400">{hardwareSettings.brightness ?? '-'}</span>
                        </div>
                        <input
                          type="range"
                          min={hardwareCapabilities.brightness.min}
                          max={hardwareCapabilities.brightness.max}
                          step={hardwareCapabilities.brightness.step}
                          value={hardwareSettings.brightness ?? hardwareCapabilities.brightness.min}
                          onChange={(e) => onApplyHardwareSetting('brightness', Number(e.target.value))}
                          className="w-full accent-emerald-400 cursor-pointer"
                        />
                      </div>
                    )}

                    {hardwareCapabilities.contrast && (
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">HW Contrast</span>
                          <span className="font-mono text-slate-400">{hardwareSettings.contrast ?? '-'}</span>
                        </div>
                        <input
                          type="range"
                          min={hardwareCapabilities.contrast.min}
                          max={hardwareCapabilities.contrast.max}
                          step={hardwareCapabilities.contrast.step}
                          value={hardwareSettings.contrast ?? hardwareCapabilities.contrast.min}
                          onChange={(e) => onApplyHardwareSetting('contrast', Number(e.target.value))}
                          className="w-full accent-emerald-400 cursor-pointer"
                        />
                      </div>
                    )}

                    {hardwareCapabilities.saturation && (
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">HW Saturation</span>
                          <span className="font-mono text-slate-400">{hardwareSettings.saturation ?? '-'}</span>
                        </div>
                        <input
                          type="range"
                          min={hardwareCapabilities.saturation.min}
                          max={hardwareCapabilities.saturation.max}
                          step={hardwareCapabilities.saturation.step}
                          value={hardwareSettings.saturation ?? hardwareCapabilities.saturation.min}
                          onChange={(e) => onApplyHardwareSetting('saturation', Number(e.target.value))}
                          className="w-full accent-emerald-400 cursor-pointer"
                        />
                      </div>
                    )}

                    {hardwareCapabilities.exposureMode && hardwareCapabilities.exposureMode.length > 0 && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-300">Exposure</span>
                        <div className="flex gap-1">
                          {hardwareCapabilities.exposureMode.map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => onApplyHardwareSetting('exposureMode', mode)}
                              className={`px-2 py-0.5 rounded text-[10px] font-bold border capitalize cursor-pointer ${
                                hardwareSettings.exposureMode === mode
                                  ? 'bg-emerald-600 text-white border-emerald-400'
                                  : 'bg-white/5 text-slate-300 border-white/15 hover:bg-white/10'
                              }`}
                            >
                              {mode === 'continuous' ? 'Auto' : mode}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {hardwareCapabilities.exposureCompensation && (
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">Exposure Comp</span>
                          <span className="font-mono text-slate-400">{hardwareSettings.exposureCompensation ?? 0}</span>
                        </div>
                        <input
                          type="range"
                          min={hardwareCapabilities.exposureCompensation.min}
                          max={hardwareCapabilities.exposureCompensation.max}
                          step={hardwareCapabilities.exposureCompensation.step}
                          value={hardwareSettings.exposureCompensation ?? 0}
                          onChange={(e) => onApplyHardwareSetting('exposureCompensation', Number(e.target.value))}
                          className="w-full accent-emerald-400 cursor-pointer"
                        />
                      </div>
                    )}

                    {hardwareCapabilities.whiteBalanceMode && hardwareCapabilities.whiteBalanceMode.length > 0 && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-300">White Balance</span>
                        <div className="flex gap-1">
                          {hardwareCapabilities.whiteBalanceMode.map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => onApplyHardwareSetting('whiteBalanceMode', mode)}
                              className={`px-2 py-0.5 rounded text-[10px] font-bold border capitalize cursor-pointer ${
                                hardwareSettings.whiteBalanceMode === mode
                                  ? 'bg-emerald-600 text-white border-emerald-400'
                                  : 'bg-white/5 text-slate-300 border-white/15 hover:bg-white/10'
                              }`}
                            >
                              {mode === 'continuous' ? 'Auto' : mode}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {hardwareCapabilities.zoom && (
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">Optical/HW Zoom</span>
                          <span className="font-mono text-slate-400">{hardwareSettings.zoom ?? hardwareCapabilities.zoom.min}</span>
                        </div>
                        <input
                          type="range"
                          min={hardwareCapabilities.zoom.min}
                          max={hardwareCapabilities.zoom.max}
                          step={hardwareCapabilities.zoom.step}
                          value={hardwareSettings.zoom ?? hardwareCapabilities.zoom.min}
                          onChange={(e) => onApplyHardwareSetting('zoom', Number(e.target.value))}
                          className="w-full accent-emerald-400 cursor-pointer"
                        />
                      </div>
                    )}
                  </div>
                )}

                {/* 5. Live Image Enhancement Controls (Works on Any Camera) */}
                {onImageAdjustmentsChange && (
                  <div className="pt-2.5 border-t border-white/15 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-extrabold uppercase tracking-wider text-brand-300 flex items-center space-x-1">
                        <Sparkles className="w-3 h-3" />
                        <span>Image Tuning</span>
                      </span>
                      {isTunedSoftware && onResetImageAdjustments && (
                        <button
                          type="button"
                          onClick={onResetImageAdjustments}
                          className="text-[10px] font-semibold text-amber-300 hover:text-amber-200 underline cursor-pointer"
                        >
                          Reset
                        </button>
                      )}
                    </div>

                    <div className="space-y-0.5">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-slate-300">Brightness</span>
                        <span className="font-mono text-slate-400">{imageAdjustments.brightness}%</span>
                      </div>
                      <input
                        type="range"
                        min={50}
                        max={150}
                        step={2}
                        value={imageAdjustments.brightness}
                        onChange={(e) => onImageAdjustmentsChange({ brightness: Number(e.target.value) })}
                        className="w-full accent-brand-400 cursor-pointer"
                      />
                    </div>

                    <div className="space-y-0.5">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-slate-300">Contrast</span>
                        <span className="font-mono text-slate-400">{imageAdjustments.contrast}%</span>
                      </div>
                      <input
                        type="range"
                        min={50}
                        max={150}
                        step={2}
                        value={imageAdjustments.contrast}
                        onChange={(e) => onImageAdjustmentsChange({ contrast: Number(e.target.value) })}
                        className="w-full accent-brand-400 cursor-pointer"
                      />
                    </div>

                    <div className="space-y-0.5">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-slate-300">Saturation</span>
                        <span className="font-mono text-slate-400">{imageAdjustments.saturation}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={200}
                        step={5}
                        value={imageAdjustments.saturation}
                        onChange={(e) => onImageAdjustmentsChange({ saturation: Number(e.target.value) })}
                        className="w-full accent-brand-400 cursor-pointer"
                      />
                    </div>

                    <div className="space-y-0.5">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-slate-300">Text Clarity / Sharpen</span>
                        <span className="font-mono text-slate-400">{imageAdjustments.sharpness}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        value={imageAdjustments.sharpness}
                        onChange={(e) => onImageAdjustmentsChange({ sharpness: Number(e.target.value) })}
                        className="w-full accent-brand-400 cursor-pointer"
                      />
                    </div>

                    {onZoomChange && (
                      <div className="space-y-1.5 pt-2 border-t border-white/10">
                        <div className="flex justify-between items-center text-[11px]">
                          <span className="text-slate-200 font-bold">Camera Zoom</span>
                          <div className="flex items-center space-x-1.5">
                            <span className="font-mono text-amber-300 font-bold">{zoomLevel.toFixed(2).replace(/\.?0+$/, '')}×</span>
                            {zoomLevel > 1 && onResetZoom && (
                              <button
                                type="button"
                                onClick={onResetZoom}
                                className="text-[10px] font-semibold text-amber-300 hover:text-amber-200 underline cursor-pointer"
                              >
                                Reset
                              </button>
                            )}
                          </div>
                        </div>
                        <input
                          type="range"
                          min={1}
                          max={4}
                          step={0.1}
                          value={zoomLevel}
                          onChange={(e) => onZoomChange(Number(e.target.value))}
                          className="w-full accent-amber-400 cursor-pointer"
                        />
                        <div className="grid grid-cols-4 gap-1">
                          {[1, 1.5, 2, 3].map((presetZoom) => (
                            <button
                              key={presetZoom}
                              type="button"
                              onClick={() => onZoomChange(presetZoom)}
                              className={`py-1 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer ${
                                Math.abs(zoomLevel - presetZoom) < 0.05
                                  ? 'bg-amber-500 text-slate-950 border-amber-300'
                                  : 'bg-white/5 text-slate-300 border-white/15 hover:bg-white/15'
                              }`}
                            >
                              {presetZoom}×
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        {triggerFlash && (
          <div className="absolute inset-0 bg-white z-50 animate-shutter-flash pointer-events-none" />
        )}

        {/* Camera Unavailable Overlay */}
        {isCameraUnavailable ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center z-20 bg-slate-950/95 backdrop-blur-md animate-fade-in">
            <div className="max-w-md bg-gradient-to-b from-red-950/90 to-slate-950/90 border border-red-500/50 rounded-2xl p-6 text-red-200 shadow-2xl shadow-red-950/50 space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-red-500/20 text-red-400 border border-red-500/30 flex items-center justify-center mx-auto shadow-inner">
                <CameraOff className="w-6 h-6" />
              </div>
              <div>
                <h4 className="font-extrabold text-base text-white tracking-wide">Camera Unavailable</h4>
                <p className="text-xs text-red-300 mt-1.5 leading-relaxed">{errorMessage}</p>
              </div>
              {devices.length > 0 && (
                <div className="pt-1">
                  <select
                    value={selectedDeviceId}
                    onChange={(e) => onSwitchCamera(e.target.value)}
                    className="w-full bg-slate-900/90 text-white text-xs rounded-xl px-3 py-2 border border-white/20 outline-none focus:ring-2 focus:ring-brand-500 cursor-pointer"
                    title="Select a different camera"
                  >
                    {devices.map((d, idx) => (
                      <option key={d.deviceId || idx} value={d.deviceId} className="bg-slate-900 text-white">
                        {getCameraLabel(d)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="pt-1.5 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (onRetryCamera) {
                      onRetryCamera();
                    } else {
                      if (onEnsureStream) onEnsureStream();
                      onSwitchCamera(selectedDeviceId);
                    }
                  }}
                  className="inline-flex items-center space-x-2 px-5 py-2.5 bg-red-600 hover:bg-red-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-red-600/30 transition-all active:scale-95 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Camera Stream</span>
                </button>
                {onResolutionPresetChange && resolutionPreset !== '1080p' && (
                  <button
                    type="button"
                    onClick={() => onResolutionPresetChange('1080p')}
                    className="inline-flex items-center space-x-1.5 px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-100 border border-white/20 font-bold text-xs rounded-xl transition-all active:scale-95 cursor-pointer"
                  >
                    <span>Try Safe 1080p</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : isBoxStationFinished ? (
          /* Overlay for PC 1 when Box Level (1 & 2) is finished */
          <div className="absolute inset-0 bg-slate-950/85 backdrop-blur-sm z-25 flex flex-col items-center justify-center p-6 text-center animate-fade-in">
            <div className="w-14 h-14 rounded-2xl btn-primary-gradient text-white flex items-center justify-center shadow-xl shadow-brand-500/30 mb-3 animate-bounce">
              <Package className="w-7 h-7" />
            </div>
            <h3 className="text-lg font-extrabold text-white mb-1">
              Box Level Shots Completed! (2/2)
            </h3>
            <p className="text-xs text-blue-200 max-w-sm mb-4 leading-relaxed">
              Shot 1 (Box A) and Shot 2 (Box B) are safely saved. PC 2 can now continue with Shots 3 to 7 (Book Level).
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
              {onRetakeShot && (
                <>
                  <button
                    type="button"
                    onClick={() => onRetakeShot(1)}
                    className="flex items-center space-x-1.5 px-4 py-2.5 rounded-xl font-semibold text-xs text-white bg-white/10 hover:bg-white/20 border border-white/20 transition-all active:scale-95 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Retake 1. Box A</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onRetakeShot(2)}
                    className="flex items-center space-x-1.5 px-4 py-2.5 rounded-xl font-semibold text-xs text-white bg-white/10 hover:bg-white/20 border border-white/20 transition-all active:scale-95 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Retake 2. Box B</span>
                  </button>
                </>
              )}
              {onNextJournal && (
                <button
                  onClick={onNextJournal}
                  className="flex items-center space-x-2 px-6 py-2.5 rounded-xl font-bold text-xs text-white btn-primary-gradient shadow-lg shadow-brand-500/30 hover:scale-105 active:scale-95 transition-all cursor-pointer"
                >
                  <span>Proceed to Next Box</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        ) : currentStep === 'COMPLETE' ? (
          /* Overlay when All Verification Shots are Completed */
          <div className="absolute inset-0 bg-slate-950/85 backdrop-blur-sm z-25 flex flex-col items-center justify-center p-6 text-center animate-fade-in">
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-emerald-500 to-teal-400 text-white flex items-center justify-center shadow-xl shadow-emerald-500/30 mb-3 animate-bounce">
              <CheckCircle2 className="w-8 h-8" />
            </div>
            <h3 className="text-lg font-extrabold text-white mb-1">
              Verification Photos Completed!
            </h3>
            <p className="text-xs text-emerald-200 max-w-sm mb-4 leading-relaxed">
              All required photos are saved. Click below to verify the next journal.
            </p>
            {onNextJournal && (
              <button
                onClick={onNextJournal}
                className="flex items-center space-x-2 px-7 py-3 rounded-xl font-bold text-sm text-white btn-primary-gradient shadow-xl shadow-brand-500/30 hover:scale-105 active:scale-95 transition-all cursor-pointer ring-2 ring-white/30"
              >
                <span>{stationRole === 'box_level' ? 'Proceed to Next Box' : 'Proceed to Next Journal'}</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            )}
          </div>
        ) : stationRole === 'book_level' && !hasBoxShots && (currentStep === 'CAPTURE_SHOT_1' || currentStep === 'CAPTURE_SHOT_2') ? (
          /* Overlay for PC 2 while waiting for PC 1 to capture Box A & Box B */
          <div className="absolute inset-0 bg-slate-950/80 backdrop-blur-xs z-25 flex flex-col items-center justify-center p-6 text-center animate-fade-in">
            <div className="w-14 h-14 rounded-2xl btn-primary-gradient text-white flex items-center justify-center shadow-xl shadow-brand-500/30 mb-3 animate-pulse">
              <Package className="w-7 h-7" />
            </div>
            <h3 className="text-lg font-extrabold text-white mb-1">
              Waiting for PC 1 (Box Level)
            </h3>
            <p className="text-xs text-indigo-200 max-w-sm mb-4 leading-relaxed">
              PC 1 is capturing <b>Shot 1 (Box A)</b> & <b>Shot 2 (Box B)</b>. As soon as PC 1 snaps them, this screen will automatically activate for <b>Shot 3 (Front Cover)</b>!
            </p>
            <div className="flex items-center space-x-2 px-3.5 py-1.5 rounded-full bg-indigo-950/80 border border-indigo-700 text-indigo-300 text-[11px] font-semibold shadow-inner">
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-400" />
              <span>Listening for live Box sync...</span>
            </div>
          </div>
        ) : null}
      </div>

      {/* Bottom Shutter Capture Bar */}
      {isStepCaptureActive && !isBoxStationFinished && !(stationRole === 'book_level' && !hasBoxShots && !isRetaking && (currentStep === 'CAPTURE_SHOT_1' || currentStep === 'CAPTURE_SHOT_2')) && (
        <div className={`p-3.5 border-t flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 transition-colors ${
          isRetaking ? 'bg-amber-950/80 border-amber-500/60' : 'bg-slate-900 border-slate-800'
        }`}>
          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-3 pl-1">
            <div className="text-xs text-slate-200">
              <span>{isRetaking ? 'Retaking ' : 'Capturing '} <b className={isRetaking ? 'text-amber-400 font-extrabold' : 'text-brand-400 font-bold'}>{stationRole === 'box_spine' ? `Shot ${shotNum} (Box+Spine 1, 2, 4)` : `Shot ${shotNum} of 7`}</b>: {currentDef.label}</span>
              {isRetaking ? (
                <span className="ml-2 text-[10px] font-black px-2 py-0.5 rounded bg-amber-500 text-slate-950 border border-amber-300 shadow-sm animate-bounce">
                  ⚠️ RETAKE
                </span>
              ) : (
                <span className={`ml-2 text-[10px] font-bold px-2 py-0.5 rounded border ${
                  currentDef.scope === 'box_level'
                    ? 'bg-blue-900/60 text-blue-300 border-blue-800'
                    : 'bg-indigo-900/60 text-indigo-300 border-indigo-800'
                }`}>
                  {currentDef.scope === 'box_level' ? '📦 Box Level' : '📖 Book Level'}
                </span>
              )}
              {stationRole !== 'box_level' && hasBoxShots && shotNum === 3 && (
                <span className="ml-2 text-[10px] font-bold text-emerald-400">
                  ✓ Box Shots 1 & 2 Loaded
                </span>
              )}
              {czurPedalConnected && (
                <span
                  className="ml-2 inline-flex items-center space-x-1 text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-950/80 text-emerald-300 border border-emerald-500/40"
                  title="CZUR Foot Pedal / Hand Button detected — step on pedal to capture"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
                  <span>Foot Pedal Ready</span>
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center space-x-2 shrink-0">
            {isRetaking && onCancelRetake && (
              <button
                type="button"
                onClick={onCancelRetake}
                className="flex items-center space-x-1 px-4 py-2.5 rounded-xl font-bold text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 transition-all active:scale-95 cursor-pointer"
              >
                <span>Cancel Retake</span>
              </button>
            )}

            {canUndo && onUndo && !isRetaking && (
              <button
                type="button"
                onClick={onUndo}
                title={`Undo last action (${undoLabel || 'previous shot'})`}
                className="flex items-center space-x-1.5 px-4 py-2.5 rounded-xl font-bold text-xs bg-slate-800/90 hover:bg-slate-700 text-amber-300 border border-amber-500/40 transition-all active:scale-95 cursor-pointer shadow-sm"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Undo {undoLabel || ''}</span>
              </button>
            )}

            <button
              onClick={handleCaptureClick}
              disabled={!isStreaming || isCapturing}
              className={`flex items-center justify-center space-x-2 px-7 py-2.5 rounded-xl font-bold text-sm transition-all duration-200 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed shrink-0 cursor-pointer ${
                isRetaking
                  ? 'bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black border border-amber-300 ring-2 ring-amber-400 shadow-lg shadow-amber-500/40'
                  : 'btn-primary-gradient text-white'
              }`}
            >
              <Camera className="w-4 h-4" />
              <span>{isCapturing ? 'Saving to PC...' : isRetaking ? `Retake Shot ${shotNum} (Replace)` : `Take Shot ${shotNum}`}</span>
            </button>
          </div>
        </div>
      )}

    </div>
  );
};
