import { startService } from './server.js';

const DEFAULT_PORT = 8787;

function parsePort(value: string | undefined): number {
  if (value === undefined || value.trim().length === 0) return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`TESSERA_PORT must be an integer between 0 and 65535 (got "${value}")`);
  }
  return port;
}

async function main(): Promise<void> {
  const token = process.env['TESSERA_TOKEN'] ?? '';
  if (token.trim().length === 0) {
    console.error(
      'TESSERA_TOKEN is required. Example (bash): TESSERA_TOKEN=dev-token pnpm --filter @agenticos/tessera-service start',
    );
    console.error(
      'Example (PowerShell): $env:TESSERA_TOKEN="dev-token"; pnpm --filter @agenticos/tessera-service start',
    );
    process.exitCode = 1;
    return;
  }
  const host = process.env['TESSERA_HOST'] ?? '127.0.0.1';
  const port = parsePort(process.env['TESSERA_PORT'] ?? process.env['PORT']);

  const service = await startService({ host, port, token });
  console.log(`Tessera service listening on ${service.url}`);
  console.log(`  health: ${service.url}/health`);
  console.log(`  ops:    POST ${service.url}/v1/ops/{operation}  (or POST ${service.url}/v1/ops with {"op","input"})`);
  console.log('  backend: in-memory (no runner; analyze returns 503 RUNNER_UNAVAILABLE)');

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    console.log(`\nReceived ${signal}; shutting down...`);
    service.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error('Failed to close Tessera service:', error instanceof Error ? error.message : error);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
