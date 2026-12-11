import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { hashSync } from 'bcryptjs';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

/** Chống dò mật khẩu ở tầng HTTP (API-T08, NFR-08). Logic chi tiết ở login-throttle.spec.ts. */
describe('POST /auth/login – giới hạn số lần thử (API-T08)', () => {
  let app: INestApplication;
  const user = { id: 'u1', email: 'a@b.co', fullName: 'An', role: 'CUSTOMER', passwordHash: hashSync('matkhau123', 4) };
  const prisma = { user: { findUnique: jest.fn().mockResolvedValue(user) } };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(prisma).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app, undefined, 1);
    await app.init();
  });
  afterAll(() => app.close());

  const login = (ip: string, password: string) =>
    request(app.getHttpServer()).post('/api/v1/auth/login').set('X-Forwarded-For', ip).send({ email: 'a@b.co', password });

  it('lần thứ 6 trong một phút từ cùng IP nhận 429 kèm Retry-After, không kiểm tra mật khẩu nữa; IP khác không bị ảnh hưởng', async () => {
    for (let i = 0; i < 5; i += 1) await login('203.0.113.1', 'sai-mat-khau1').expect(401);
    prisma.user.findUnique.mockClear();

    const blocked = await login('203.0.113.1', 'matkhau123').expect(429);

    expect(blocked.body.code).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.body.details.retryAfterSeconds).toBe(Number(blocked.headers['retry-after']));
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    await login('203.0.113.2', 'matkhau123').expect(200);
  });
});
