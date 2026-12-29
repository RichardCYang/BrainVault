import type { Request, Response } from "express";

export function abortOnIdleStream(readProgress: () => number, abort: () => void, minBytesPerSecond = 0) {
  let progress = readProgress();
  let lastProgressAt = performance.now();
  const timer = setInterval(() => {
    const current = readProgress();
    const elapsed = performance.now() - lastProgressAt;
    // For large transfers require sustained progress over a full window.
    if (minBytesPerSecond && elapsed < 30_000) return;
    if (current > progress && current - progress >= minBytesPerSecond * elapsed / 1000) {
      progress = current;
      lastProgressAt = performance.now();
    } else if (elapsed >= 30_000) {
      clearInterval(timer);
      abort();
    }
  }, 5_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function limitUploadIdleTime(req: Request, res: Response) {
  const socket = req.socket;
  if (!socket || req.readableEnded) return;
  const stop = abortOnIdleStream(() => socket.bytesRead, () => req.destroy());
  const cleanup = () => {
    stop();
    req.off("end", cleanup);
    req.off("close", cleanup);
    res.off("finish", cleanup);
    res.off("close", cleanup);
  };
  req.once("end", cleanup);
  req.once("close", cleanup);
  res.once("finish", cleanup);
  res.once("close", cleanup);
}
