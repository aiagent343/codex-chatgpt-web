export interface SingleFlightLock {
  current: boolean;
}

export async function runSingleFlight<T>(lock: SingleFlightLock, action: () => Promise<T>): Promise<T | undefined> {
  if (lock.current) return undefined;
  lock.current = true;
  try {
    return await action();
  } finally {
    lock.current = false;
  }
}
