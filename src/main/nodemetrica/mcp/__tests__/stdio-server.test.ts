import { describe, expect, it } from 'vitest';

import { ServerLifetime } from '../stdio-server';

describe('ServerLifetime', () => {
  it('cancels the work in progress at shutdown and waits for its cleanup', async () => {
    const lifetime = new ServerLifetime();
    const steps: string[] = [];
    const handler = lifetime.track(
      (_input: unknown, signal: AbortSignal) =>
        new Promise<string>((resolve) =>
          signal.addEventListener('abort', () => {
            steps.push('annullato');
            setTimeout(() => {
              steps.push('pulito');
              resolve('fine');
            }, 20);
          }),
        ),
    );
    const work = handler({}, { signal: new AbortController().signal });
    await lifetime.shutdown(5_000);
    expect(steps).toEqual(['annullato', 'pulito']);
    await expect(work).resolves.toBe('fine');
  });

  it('does not wait longer than the grace time', async () => {
    const lifetime = new ServerLifetime();
    void lifetime.track(() => new Promise(() => undefined))({}, { signal: new AbortController().signal });
    const started = Date.now();
    await lifetime.shutdown(50);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('passes the request’s own cancellation through', async () => {
    const lifetime = new ServerLifetime();
    const request = new AbortController();
    const seen = lifetime.track(async (_input: unknown, signal: AbortSignal) => signal)({}, { signal: request.signal });
    request.abort();
    expect((await seen).aborted).toBe(true);
  });
});
