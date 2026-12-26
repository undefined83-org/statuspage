let ok = false;
for (const port of [
  process.env.PORT ?? '8080',
  process.env.STATUS_PAGE_SERVICE_HEALTH_PORT ?? '8082',
]) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(3000),
    });
    if (r.ok) {
      ok = true;
      break;
    }
  } catch {
    // Try the next health port.
  }
}
process.exitCode = ok ? 0 : 1;
