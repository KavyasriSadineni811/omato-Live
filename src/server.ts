import { createApp } from './app.js';

async function main() {
  const tomato = await createApp();
  tomato.startWorkers();

  await tomato.app.listen({
    port: tomato.config.port,
    host: tomato.config.host
  });

  tomato.app.log.info(
    `Tomato Live API listening on http://${tomato.config.host}:${tomato.config.port} (docs: /docs)`
  );

  const shutdown = async (signal: string) => {
    tomato.app.log.info({ signal }, 'Shutting down gracefully...');
    try {
      await tomato.closeAll();
      process.exit(0);
    } catch (err) {
      tomato.app.log.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start Tomato Live backend:', err);
  process.exit(1);
});
