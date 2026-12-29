/**
 * Finds the position with GPS and the network at the same time.
 *
 * Phones without Google services (many Huawei and Honor models) often have no network position, and
 * GPS is slow indoors. Phones with an aggressive battery saver can leave a request without any
 * answer, not even the timeout. So neither source may hold up the other, and there is a last limit.
 */

const GPS_TIMEOUT_MS = 30000;
/** How long a usable network position waits for a better one from GPS. */
const GPS_HEAD_START_MS = 8000;
/** Offices are matched within about 500 m, so a rougher position waits for GPS to finish. */
const GOOD_ACCURACY_M = 500;
const LAST_LIMIT_MS = 40000;

const PERMISSION_DENIED = 1;
const TIMEOUT = 3;

export const getBestPosition = (geolocation: Geolocation, fresh: boolean): Promise<GeolocationPosition> =>
  new Promise((resolve, reject) => {
    let network: GeolocationPosition | null = null;
    let gpsError: { code: number; message: string } | null = null;
    let networkFailed = false;
    let headStart: ReturnType<typeof setTimeout> | undefined;

    const stop = () => { clearTimeout(headStart); clearTimeout(lastLimit); };
    const done = (pos: GeolocationPosition) => { stop(); resolve(pos); };
    const fail = (err: { code: number; message: string }) => { stop(); reject(err); };

    const lastLimit = setTimeout(
      () => (network ? done(network) : fail(gpsError ?? { code: TIMEOUT, message: 'No answer from the device' })),
      LAST_LIMIT_MS,
    );

    geolocation.getCurrentPosition(done, err => {
      gpsError = err;
      if (network) done(network);
      else if (networkFailed || err.code === PERMISSION_DENIED) fail(err);
    }, { enableHighAccuracy: true, timeout: GPS_TIMEOUT_MS, maximumAge: fresh ? 0 : 60000 });

    geolocation.getCurrentPosition(pos => {
      network = pos;
      if (gpsError) done(pos);
      else if (pos.coords.accuracy <= GOOD_ACCURACY_M) headStart = setTimeout(() => done(pos), GPS_HEAD_START_MS);
    }, () => {
      networkFailed = true;
      if (gpsError) fail(gpsError);
    }, { enableHighAccuracy: false, timeout: GPS_TIMEOUT_MS, maximumAge: 60000 });
  });
