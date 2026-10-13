const databaseCloseWaitCell = new Int32Array(new SharedArrayBuffer(4));
export const DATABASE_CLOSE_BUSY_RETRY_LIMIT = 100;

function isTransientDatabaseCloseLock(error: unknown): boolean {
  return error instanceof Error && /database is locked|SQLITE_BUSY/i.test(error.message);
}

export function closeSqliteWithBusyRetry(
  sqlite: { close(throwOnError?: boolean): void },
  gc: () => void = () => Bun.gc(true),
  wait: (milliseconds: number) => void = milliseconds => {
    Atomics.wait(databaseCloseWaitCell, 0, 0, milliseconds);
  },
): void {
  for (let attempt = 1; attempt <= DATABASE_CLOSE_BUSY_RETRY_LIMIT; attempt += 1) {
    gc();
    try {
      sqlite.close(true);
      return;
    } catch (error) {
      if (!isTransientDatabaseCloseLock(error) || attempt === DATABASE_CLOSE_BUSY_RETRY_LIMIT) throw error;
      wait(10);
    }
  }
}
