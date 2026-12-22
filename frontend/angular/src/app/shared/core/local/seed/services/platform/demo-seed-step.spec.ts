import { DemoSeedStep } from './demo-seed-step';

describe('demo seed preparation', () => {
  it('joins simultaneous requests, retries a failed write and keeps a successful result', async () => {
    const prepare = vi.fn().mockRejectedValueOnce(new Error('write failed')).mockResolvedValue(undefined);
    const step = new DemoSeedStep(prepare);
    const first = step.run();
    expect(step.run()).toBe(first);
    await expect(first).rejects.toThrow('write failed');
    expect(step.ready).toBe(false);
    const retry = step.run();
    expect(retry).not.toBe(first);
    await retry;
    expect(step.ready).toBe(true);
    await step.run();
    expect(prepare).toHaveBeenCalledTimes(2);
  });
});
