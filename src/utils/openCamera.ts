export type CameraFailure = 'denied' | 'busy' | 'missing' | 'unsupported' | 'unknown';

export const CAMERA_MESSAGES: Record<CameraFailure, string> = {
  denied: 'Camera is blocked for this app.',
  busy: 'Camera is used by another app. Close it and retry.',
  missing: 'No camera was found on this device.',
  unsupported: 'This browser cannot show the camera here.',
  unknown: 'Camera could not be started.',
};

export const getCameraFailure = (err: any): CameraFailure => {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError': return 'denied';
    case 'NotReadableError':
    case 'AbortError': return 'busy';
    case 'NotFoundError': return 'missing';
    case 'NotSupportedError': return 'unsupported';
    default: return 'unknown';
  }
};

const RETRY_DELAY_MS = 700;

/**
 * Opens the camera with simpler requests when the first one fails. Some phones refuse the size or the
 * camera side, and some need a moment after another app or tab has released the camera.
 */
export const openCamera = async (mode: 'user' | 'environment'): Promise<MediaStream> => {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw Object.assign(new Error('getUserMedia is not available'), { name: 'NotSupportedError' });
  }
  const requests: MediaTrackConstraints[] = [
    { facingMode: mode, width: { ideal: 1080 }, height: { ideal: 1440 } },
    { facingMode: mode },
  ];
  let lastError: unknown;
  for (const video of [...requests, true]) {
    try {
      return await navigator.mediaDevices.getUserMedia({ video });
    } catch (err) {
      lastError = err;
      // Asking again does not help here, and could show the question twice.
      if (getCameraFailure(err) === 'denied') break;
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
  throw lastError;
};
