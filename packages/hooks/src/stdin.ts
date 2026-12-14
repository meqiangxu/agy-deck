import type { Readable } from 'node:stream';

export const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;

/**
 * Reads stdin up to {@link maxBytes}, returning `''` immediately for TTYs,
 * oversized inputs, stream errors, or abort signals.
 */
export async function readStdin(
  stdin: Readable,
  maxBytes: number = DEFAULT_MAX_STDIN_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  if (
    (stdin as { isTTY?: boolean }).isTTY === true ||
    maxBytes <= 0 ||
    signal?.aborted === true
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

    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
