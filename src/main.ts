import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const logger = new Logger('GoldTerminal');
  const app = await NestFactory.create(AppModule);

  const port = Number(process.env.PORT ?? 3005);
  const allowedOrigins = (
    process.env.CORS_ORIGIN ?? `http://localhost:${port},http://127.0.0.1:${port}`
  )
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.setGlobalPrefix('api');
  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.enableShutdownHooks();

  await app.listen(port);
  logger.log(`Gold Terminal running on http://localhost:${port}`);
}

void bootstrap();
