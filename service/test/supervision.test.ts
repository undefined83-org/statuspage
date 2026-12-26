import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { supervise } from '../src/supervise.ts';
const module = fileURLToPath(new URL('../src/supervise.ts', import.meta.url));
function launcher(child: string, grace = 500) {
  return spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import {supervise} from ${JSON.stringify(module)}; process.exitCode=await supervise(process.execPath,['-e',${JSON.stringify(child)}],process.env,${grace});`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
}
describe('launcher supervision under one Node command per container', () => {
  it('an unexpected clean exit fails the container', async () =>
    expect(await supervise(process.execPath, ['-e', 'process.exit(0)'])).toBe(
      1,
    ));
  it('administrative commands may complete successfully', async () =>
    expect(
      await supervise(
        process.execPath,
        ['-e', 'process.exit(0)'],
        process.env,
        1000,
        true,
      ),
    ).toBe(0));
  it('a failing child fails the container and a missing executable cannot leave it up', async () => {
    expect(await supervise(process.execPath, ['-e', 'process.exit(7)'])).toBe(
      7,
    );
    expect(await supervise('/nonexistent/status-service', [])).toBe(1);
  });
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'forwards %s and allows graceful child cleanup',
    async (signal) => {
      const child = launcher(
        "process.on('SIGTERM',()=>{console.log('drained');process.exit(0)});console.log('ready');setInterval(()=>{},1000)",
      );
      let output = '';
      child.stdout!.on('data', (b) => (output += b));
      while (!output.includes('ready')) await delay(10);
      const exit = once(child, 'exit');
      child.kill(signal);
      expect((await exit)[0]).toBe(0);
      expect(output).toContain('drained');
    },
  );
  it('kills a child ignoring termination within bounded grace', async () => {
    const child = launcher(
      "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)",
      100,
    );
    let output = '';
    child.stdout!.on('data', (b) => (output += b));
    while (!output.includes('ready')) await delay(10);
    const start = performance.now(),
      exit = once(child, 'exit');
    child.kill('SIGTERM');
    expect((await exit)[0]).toBe(1);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
