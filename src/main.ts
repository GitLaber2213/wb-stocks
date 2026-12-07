import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { AppModule } from './app.module';
import { SyncService } from './sync.service';

async function bootstrap() {
  if (existsSync('.env')) loadEnvFile();

  if (process.argv.includes('--once')) {
    const app = await NestFactory.createApplicationContext(AppModule);
    try {
      const ok = await app.get(SyncService).run();
      process.exitCode = ok ? 0 : 1;
    } finally {
      await app.close();
    }
    return;
  }

  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000, '127.0.0.1');
  app.get(SyncService).start();
}
void bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
