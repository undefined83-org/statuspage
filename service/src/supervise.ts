import { spawn } from 'node:child_process';
// A single command per container replaces the old API/renderer pair. tini in
// the image reaps adopted children; this layer forwards signals and bounds drain.
export async function supervise(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  graceMs = 40000,
  allowCleanExit = false,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: 'inherit' });
    let timer: ReturnType<typeof setTimeout> | undefined,
      stopping = false;
    const shutdown = (): void => {
      if (stopping) return;
      stopping = true;
      child.kill('SIGTERM');
      timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
      timer.unref();
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      process.off('SIGTERM', shutdown);
      process.off('SIGINT', shutdown);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    child.once('error', () => {
      cleanup();
      resolve(1);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      resolve(
        (stopping || allowCleanExit) && signal === null && code === 0
          ? 0
          : code && code > 0
            ? code
            : 1,
      );
    });
  });
}
