import type { Readable } from 'node:stream';

export const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;

/**
 * Reads stdin up to {@link maxBytes}, returning `''` immediately for TTYs,
 * oversized inputs, ended/destroyed/closed streams, premature close, stream
 * errors, or abort signals.
 */
export async function readStdin(
  stdin: Readable,
  maxBytes: number = DEFAULT_MAX_STDIN_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  if (
    (stdin as { isTTY?: boolean }).isTTY === true ||
    maxBytes <= 0 ||
    signal?.aborted === true ||
    stdin.readableEnded ||
    stdin.destroyed ||
    stdin.closed
  ) {
    return '';
  }

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let done = false;

    const cleanup = (): void => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      stdin.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (value: string): void => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
      resolve(value);
    };

    const onAbort = (): void => {
      stdin.pause();
      (stdin as { unref?: () => void }).unref?.();
      finish('');
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        stdin.pause();
        (stdin as { unref?: () => void }).unref?.();
        finish('');
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      finish(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (): void => {
      finish('');
    };

    const onClose = (): void => {
      finish('');
    };

    stdin.on('end', onEnd);
    stdin.on('error', onError);
    stdin.on('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    stdin.on('data', onData);
  });
}
