
import React, { useState, useEffect, useRef } from 'react';
import { Loader2, AlertTriangle } from 'lucide-react';

// Hooks
import { useCamera } from '../hooks/attendance/useCamera';
import { useGeoLocation } from '../hooks/attendance/useGeoLocation';
import { useAttendance } from '../hooks/attendance/useAttendance';
import { useSubscription } from '../context/SubscriptionContext';
import { useToast } from '../context/ToastContext';
import { NO_LOCATION_ADDRESS, addNoLocationRemark, buildNoLocationRemarks, stripNoLocationRemark } from '../utils/attendanceUtils';

// UI Components
import { AttendanceHeader } from '../components/attendance/AttendanceHeader';
import { CameraFeed } from '../components/attendance/CameraFeed';
import { LocationDisplay } from '../components/attendance/LocationDisplay';
import { AttendanceActions } from '../components/attendance/AttendanceActions';

/** Whether the browser still has to ask the employee for the location permission. */
const isLocationQuestionOpen = async (): Promise<boolean> => {
  try {
    return (await navigator.permissions.query({ name: 'geolocation' })).state === 'prompt';
  } catch {
    return false;
  }
};

interface AttendanceProps {
  user: any;
  autoStart?: 'OFFICE' | 'FACTORY' | 'FINISH';
  onFinish?: () => void;
}

const Attendance: React.FC<AttendanceProps> = ({ user, autoStart, onFinish }) => {
  const { showToast } = useToast();

  // 1. Logic Hooks
  const {
    currentTime, activeRecord, appConfig, isLoading, status, submitPunch
  } = useAttendance(user, onFinish);

  const {
    videoRef, stream, error: cameraError, facingMode, isTorchOn,
    startCamera, stopCamera, toggleCamera, toggleTorch, takeSelfie,
    takePhoto, loading: cameraLoading
  } = useCamera();

  const {
    location, isLocating, error: locationError, failure: locationFailure, diagnostics: locationDiagnostics, detectLocation
  } = useGeoLocation();

  // Subscription check for write access
  const { canPerformAction, subscription } = useSubscription();
  const canPunch = canPerformAction('write');

  // 2. Local UI State
  const [remarks, setRemarks] = useState('');
  const [dutyType, setDutyType] = useState<'OFFICE' | 'FACTORY'>('OFFICE');
  const [isMobile, setIsMobile] = useState(false);
  const [fallbackPhoto, setFallbackPhoto] = useState<string | null>(null);
  const [skipLocationChosen, setSkipLocationChosen] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cameraInitialized = useRef(false);

  // Check-out does not save a location, so it never waits for one.
  const isCheckOut = !!activeRecord && !activeRecord.checkOut;
  const canSkipLocation = !isCheckOut && !location && !isLocating && !!locationError
    && appConfig?.allowCheckInWithoutLocation !== false;
  const withoutLocation = canSkipLocation && skipLocationChosen;
  const locationReady = isCheckOut || !!location || withoutLocation;
  // The auto-written remark does not count as the mandatory factory details.
  const factoryInputMissing = dutyType === 'FACTORY'
    && !(withoutLocation ? stripNoLocationRemark(remarks) : remarks.trim());

  const handleToggleWithoutLocation = () => {
    setRemarks(current => skipLocationChosen
      ? stripNoLocationRemark(current)
      : addNoLocationRemark(current, dutyType === 'FACTORY'));
    setSkipLocationChosen(!skipLocationChosen);
  };

  // A retry can succeed after the option was chosen. Do not save the remark with a real location.
  useEffect(() => {
    if (location && skipLocationChosen) {
      setSkipLocationChosen(false);
      setRemarks(stripNoLocationRemark);
    }
  }, [location, skipLocationChosen]);

  // 3. Initialize hardware once when data is ready
  useEffect(() => {
    setIsMobile(/iPhone|iPad|iPod|Android/i.test(navigator.userAgent));
  }, []);

  useEffect(() => {
    if (isLoading || cameraInitialized.current) return;
    cameraInitialized.current = true;

    const start = async () => {
      const cameraStarted = Promise.resolve(startCamera('user'));
      if (isCheckOut) return;
      // Some phones drop the second permission question when two are open. Ask for the camera first,
      // but do not wait for it forever.
      if (await isLocationQuestionOpen()) {
        await Promise.race([cameraStarted, new Promise(resolve => setTimeout(resolve, 10000))]);
      }
      detectLocation(true);
    };
    start();
  }, [isLoading]);

  // Update duty type when autoStart or activeRecord changes (no camera restart)
  useEffect(() => {
    if (autoStart === 'FACTORY') setDutyType('FACTORY');
    else if (activeRecord?.dutyType) setDutyType(activeRecord.dutyType);
  }, [autoStart, activeRecord?.dutyType]);

  // 4. Handlers
  const handleTakePhoto = async () => {
    const photo = await takePhoto();
    if (photo) setFallbackPhoto(photo);
  };

  const handlePunchSubmit = async () => {
    if (!canPunch) {
      if (subscription?.status === 'EXPIRED') {
        showToast('Your trial has expired. Please upgrade to continue punching attendance.', 'warning');
      } else if (subscription?.status === 'SUSPENDED') {
        showToast('Your account is suspended. Please contact support.', 'error');
      }
      return;
    }

    if (factoryInputMissing) {
      showToast("Mandatory: Please mention the Factory Name and details in remarks.", 'warning');
      return;
    }

    if (withoutLocation && !remarks.trim()) {
      showToast('Mandatory: Please enter why your location is not available.', 'warning');
      return;
    }

    if (status !== 'idle' || !locationReady) return;

    let selfieData: string | null = null;

    // Try live stream first, then fallback photo
    if (stream && canvasRef.current) {
      selfieData = takeSelfie(canvasRef.current);
      if (!selfieData) {
        showToast('The camera is still starting. Please try again in a moment.', 'warning');
        return;
      }
    } else if (fallbackPhoto) {
      selfieData = fallbackPhoto;
    } else {
      // No photo at all — try taking one now
      selfieData = await takePhoto();
      if (selfieData) setFallbackPhoto(selfieData);
    }

    if (!selfieData) return;

    if (withoutLocation) {
      await submitPunch(
        dutyType,
        buildNoLocationRemarks(locationFailure || 'unknown', remarks, locationDiagnostics),
        { lat: 0, lng: 0, address: NO_LOCATION_ADDRESS },
        selfieData
      );
    } else {
      await submitPunch(dutyType, remarks, isCheckOut ? null : location, selfieData);
    }
  };

  const handleBack = () => {
    stopCamera();
    if (onFinish) onFinish();
  };

  const hasPhoto = !!stream || !!fallbackPhoto;

  if (isLoading) return <div className="h-screen flex items-center justify-center bg-white"><Loader2 className="animate-spin text-blue-600" size={48} /></div>;

  return (
    <div className="fixed inset-0 bg-[#fcfdfe] z-[9999] flex flex-col animate-in slide-in-from-bottom-6 duration-500 overflow-hidden">

      <AttendanceHeader
        currentTime={currentTime}
        onBack={handleBack}
      />

      <div className="flex-1 flex flex-col items-center justify-center px-6 min-h-0">
        <CameraFeed
          videoRef={videoRef}
          stream={stream}
          error={cameraError}
          facingMode={facingMode}
          isMobile={isMobile}
          isTorchOn={isTorchOn}
          toggleTorch={toggleTorch}
          toggleCamera={toggleCamera}
          showSuccess={status === 'success'}
          fallbackPhoto={fallbackPhoto}
          onTakePhoto={handleTakePhoto}
          onRetry={() => startCamera('user')}
          photoLoading={cameraLoading}
        >
          {!isCheckOut && status !== 'success' && (
            <LocationDisplay
              location={location}
              isLocating={isLocating}
              error={locationError}
              onRetry={() => detectLocation(true)}
            />
          )}
        </CameraFeed>
      </div>

      {/* Subscription Warning Banner */}
      {!canPunch && (
        <div className="px-4 py-3 bg-red-50 border-t border-red-200 flex items-center gap-2 text-red-700">
          <AlertTriangle className="w-5 h-5" />
          <span className="text-sm font-medium">
            {subscription?.status === 'EXPIRED'
              ? 'Your trial has expired. Attendance punching is disabled.'
              : 'Your account is suspended. Please contact support.'}
          </span>
        </div>
      )}

      <AttendanceActions
        dutyType={dutyType}
        dutyLabel={dutyType === 'FACTORY' ? (appConfig?.dutyLabel2 || 'Factory') : (appConfig?.dutyLabel1 || 'Office')}
        remarks={remarks}
        setRemarks={setRemarks}
        onSubmit={handlePunchSubmit}
        status={status}
        activeRecord={activeRecord}
        canSkipLocation={canSkipLocation}
        withoutLocation={withoutLocation}
        onToggleWithoutLocation={handleToggleWithoutLocation}
        isDisabled={!canPunch || !locationReady || (!isCheckOut && isLocating) || status !== 'idle' || !hasPhoto || factoryInputMissing || (withoutLocation && !remarks.trim())}
      />

      <canvas ref={canvasRef} className="hidden" />
    </div>
  );
};

export default Attendance;
