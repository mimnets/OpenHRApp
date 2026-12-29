import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { getBestPosition } from '../utils/getBestPosition';
import { openCamera } from '../utils/openCamera';
import { CameraFeed } from '../components/attendance/CameraFeed';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('getBestPosition', () => {
  const pos = (name: string, accuracy: number) => ({ name, coords: { accuracy } }) as any;
  type Answer = { after: number; pos?: any; code?: number } | null;
  const locate = (gps: Answer, network: Answer) => {
    const getCurrentPosition = (ok: any, fail: any, o: PositionOptions) => {
      const a = o.enableHighAccuracy ? gps : network;
      if (a) setTimeout(() => (a.pos ? ok(a.pos) : fail({ code: a.code, message: 'x' })), a.after);
    };
    const start = Date.now();
    return getBestPosition({ getCurrentPosition } as any, true)
      .then((p: any) => ({ result: p.name, after: Date.now() - start }), e => ({ result: e.code, after: Date.now() - start }));
  };
  const GPS = pos('gps', 10), NET = pos('net', 60), ROUGH = pos('rough', 3000);

  it.each<[string, Answer, Answer, string | number, number]>([
    ['GPS wins when it is fast', { after: 3000, pos: GPS }, { after: 500, pos: NET }, 'gps', 3000],
    ['network is used when GPS is slow', { after: 30000, code: 3 }, { after: 500, pos: NET }, 'net', 8500],
    ['works without network location (no Google services)', { after: 20000, pos: GPS }, { after: 100, code: 2 }, 'gps', 20000],
    ['a rough position waits for GPS', { after: 15000, pos: GPS }, { after: 500, pos: ROUGH }, 'gps', 15000],
    ['a rough position is better than none', { after: 30000, code: 3 }, { after: 500, pos: ROUGH }, 'rough', 30000],
    ['a refusal is reported at once', { after: 100, code: 1 }, { after: 200, code: 1 }, 1, 100],
    ['both fail', { after: 30000, code: 3 }, { after: 100, code: 2 }, 3, 30000],
    ['a phone that never answers does not hang', null, null, 3, 40000],
  ])('%s', async (_name, gps, network, result, after) => {
    const found = locate(gps, network);
    await vi.advanceTimersByTimeAsync(41000);
    expect(await found).toEqual({ result, after });
  });
});

describe('openCamera', () => {
  const camera = (...answers: string[]) => {
    const getUserMedia = vi.fn(async () => {
      const name = answers.shift();
      if (name) throw Object.assign(new Error(name), { name });
      return 'stream';
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    return getUserMedia;
  };
  const open = async () => {
    const result = openCamera('user').catch(e => e.name);
    await vi.advanceTimersByTimeAsync(5000);
    return result;
  };

  it('tries simpler requests when the phone refuses the first', async () => {
    const calls = camera('OverconstrainedError', 'NotReadableError');
    expect(await open()).toBe('stream');
    expect(calls).toHaveBeenLastCalledWith({ video: true });
  });
  it('asks only once when the permission is refused', async () => {
    const calls = camera('NotAllowedError');
    expect(await open()).toBe('NotAllowedError');
    expect(calls).toHaveBeenCalledTimes(1);
  });
  it('reports a browser without camera support', async () => {
    vi.stubGlobal('navigator', {});
    expect(await open()).toBe('NotSupportedError');
  });
});

describe('CameraFeed after a camera error', () => {
  it('still offers the phone camera, a retry and help', () => {
    const onTakePhoto = vi.fn(), onRetry = vi.fn();
    render(<CameraFeed videoRef={{ current: null }} stream={null} error="Camera is blocked for this app." facingMode="user"
      isMobile isTorchOn={false} toggleTorch={vi.fn()} toggleCamera={vi.fn()} showSuccess={false} onTakePhoto={onTakePhoto} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: /take photo/i }));
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(onTakePhoto).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /help/i }));
    expect(screen.getByText(/xiaomi, huawei/i)).toBeTruthy();
  });
});
