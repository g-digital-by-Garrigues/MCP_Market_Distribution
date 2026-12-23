import { describe, expect, it, vi } from 'vitest';

import { waitForNpm } from '../../../src/ci/wait-for-npm.js';

const opts = { packageName: '@g-digital/mcp-x', version: '2.0.0', intervalMs: 10, timeoutMs: 100 };

function clock() {
  let t = 0;
  return { now: () => t, sleep: vi.fn(async (ms: number) => void (t += ms)) };
}

function npm(answers: { one: number; all: string[] }[]) {
  let round = 0;
  return vi.fn(async (url: string | URL | Request) => {
    const answer = answers[Math.min(round, answers.length - 1)]!;
    if (String(url).endsWith('/2.0.0')) {
      if (answer.one !== 200) round += 1;
      return new Response('{}', { status: answer.one });
    }
    round += 1;
    return Response.json({ versions: Object.fromEntries(answer.all.map((v) => [v, {}])) });
  }) as unknown as typeof fetch;
}

describe('waitForNpm', () => {
  it('does not wait when npm already serves the version', async () => {
    const c = clock();
    const result = await waitForNpm({ ...opts, ...c, fetchImpl: npm([{ one: 200, all: ['2.0.0'] }]) });
    expect(result).toEqual({ visible: true, waited_ms: 0 });
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it('waits until both the version and the document npm install reads have it', async () => {
    const c = clock();
    const fetchImpl = npm([
      { one: 404, all: [] },
      { one: 200, all: ['1.0.0'] },
      { one: 200, all: ['1.0.0', '2.0.0'] },
    ]);
    expect(await waitForNpm({ ...opts, ...c, fetchImpl })).toEqual({ visible: true, waited_ms: 20 });
  });

  it('gives up at the deadline, also when npm cannot be reached', async () => {
    const c = clock();
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET')) as unknown as typeof fetch;
    const result = await waitForNpm({ ...opts, ...c, fetchImpl });
    expect(result.visible).toBe(false);
    expect(result.waited_ms).toBeLessThanOrEqual(100);
  });
});
