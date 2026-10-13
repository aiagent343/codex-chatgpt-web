import type { Writable } from "node:stream";

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export interface ProcessLineWriter {
  write(line: string): boolean;
  close(): Promise<void>;
}

export function createProcessLineWriter(
  stream: Writable,
  onFailure: (error: Error) => void,
): ProcessLineWriter {
  let writable = true;
  let pendingWrites = 0;
  let failure: Error | undefined;
  let closePromise: Promise<void> | undefined;
  let resolveClose: (() => void) | undefined;
  let rejectClose: ((error: Error) => void) | undefined;

  const settleClose = (): void => {
    if (failure) rejectClose?.(failure);
    else if (pendingWrites === 0) resolveClose?.();
  };

  const fail = (error: unknown): void => {
    if (failure) return;
    failure = asError(error);
    writable = false;
    settleClose();
    onFailure(failure);
  };

  // A failed Windows anonymous pipe emits an error even when write() also receives
  // an error callback. Keeping this listener installed prevents an Electron helper
  // from turning an expected parent disconnect into an uncaught main-process error.
  stream.on("error", fail);

  return {
    write(line: string): boolean {
      if (!writable || stream.destroyed || stream.writableEnded) return false;
      pendingWrites++;
      let completed = false;
      const complete = (error?: Error | null): void => {
        if (completed) return;
        completed = true;
        pendingWrites--;
        if (error) fail(error);
        settleClose();
      };
      try {
        stream.write(`${line}\n`, complete);
        return true;
      } catch (error) {
        complete(asError(error));
        return false;
      }
    },
    close(): Promise<void> {
      if (closePromise) return closePromise;
      writable = false;
      closePromise = new Promise<void>((resolveResult, rejectResult) => {
        resolveClose = resolveResult;
        rejectClose = rejectResult;
      });
      settleClose();
      return closePromise;
    },
  };
}
