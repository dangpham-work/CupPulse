import 'reflect-metadata';
import { type INestApplication, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { loadEnv } from './config/env';

/**
 * Tài liệu API sinh từ code (OpenAPI): giao diện ở /docs, file JSON ở /docs-json.
 * Kiểu body và luật validate do plugin @nestjs/swagger đọc từ DTO lúc `nest build` (nest-cli.json).
 */
function setupApiDocs(app: INestApplication): void {
  const config = new DocumentBuilder()
    .setTitle('BrewLite API')
    .setDescription(
      'API đặt cà phê BrewLite. Route cần đăng nhập: gọi POST /api/v1/auth/login, ' +
        'sao chép accessToken rồi bấm nút Authorize.',
    )
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, document, {
    jsonDocumentUrl: 'docs-json',
    swaggerOptions: { persistAuthorization: true },
  });
}

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const app = await NestFactory.create(AppModule);
  configureApp(app, env.CORS_ORIGIN, env.TRUST_PROXY_HOPS);
  setupApiDocs(app);
  app.enableShutdownHooks();
  await app.listen(env.PORT, '0.0.0.0');
  Logger.log(`BrewLite API chạy ở cổng ${env.PORT}`, 'Bootstrap');
}

void bootstrap();
