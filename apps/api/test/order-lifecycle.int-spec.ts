import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { TEST_CARDS } from '@brewlite/shared';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/modules/auth/token.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { PrismaService } from '../src/prisma/prisma.service';

/** Vòng đời đơn: khách hủy, lịch sử thao tác, đặt đồng thời (INT-T19 → INT-T23; FR-12, FR-13, AC-12.4, BR-07). */
const TIRAMISU = '2d8f6c0a-0000-4000-8000-000000000012';
const CROISSANT = '2d8f6c0a-0000-4000-8000-000000000011';

describe('Orders – hủy đơn, lịch sử và khóa kho (INT)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let customer: { id: string; token: string };
  let stranger: { id: string; token: string };
  let staff: { id: string; token: string };
  const server = () => app.getHttpServer();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    const user = async (name: string, role: 'CUSTOMER' | 'STAFF') => {
      const u = await prisma.user.create({
        data: { email: `${name}-${crypto.randomUUID()}@brewlite.test`, passwordHash: 'x', fullName: name, role },
      });
      return { id: u.id, token: `Bearer ${app.get(TokenService).sign({ sub: u.id, role })}` };
    };
    customer = await user('khach', 'CUSTOMER');
    stranger = await user('nguoi-la', 'CUSTOMER');
    staff = await user('nhan-vien', 'STAFF');
  });
  afterAll(() => app.close());
  beforeEach(() => prisma.product.updateMany({ where: { id: { in: [TIRAMISU, CROISSANT] } }, data: { stock: 100 } }));

  const place = (ids: string[], quantity = 1) =>
    request(server())
      .post('/api/v1/orders')
      .set('Authorization', customer.token)
      .send({ items: ids.map((productId) => ({ productId, size: 'S', quantity })) });
  const cancel = (id: string, token = customer.token) => request(server()).post(`/api/v1/orders/${id}/cancel`).set('Authorization', token);
  const pay = (orderId: string, number: string) =>
    request(server())
      .post('/api/v1/payments')
      .set('Authorization', customer.token)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ orderId, method: 'CARD', card: { number, expMonth: 12, expYear: 2035, cvv: '123' } });
  const stock = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).stock;
  const events = (orderId: string) =>
    prisma.orderStatusEvent.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      select: { fromStatus: true, status: true, actorId: true, reason: true },
    });

  it('INT-T19: chủ đơn hủy đơn chưa trả tiền, hoàn kho; hủy lại hoặc người khác hủy đều bị chặn (AC-13.1, AC-13.2, BR-17)', async () => {
    const { id } = (await place([TIRAMISU, CROISSANT], 3).expect(201)).body;
    expect((await cancel(id, stranger.token).expect(404)).body.code).toBe('ORDER_NOT_FOUND');
    expect(await stock(TIRAMISU)).toBe(97);

    const res = await cancel(id).expect(200);

    expect(res.body.status).toBe('CANCELLED');
    expect(res.body.timeline.at(-1)).toMatchObject({ status: 'CANCELLED', reason: 'CUSTOMER' });
    expect(await stock(TIRAMISU)).toBe(100);
    expect(await stock(CROISSANT)).toBe(100);
    expect((await cancel(id).expect(409)).body.code).toBe('ORDER_NOT_CANCELLABLE');
    expect(await stock(TIRAMISU)).toBe(100);
  });

  it('INT-T20: đơn đã trả tiền hoặc đang chờ cổng thanh toán thì khách không tự hủy được (BR-12)', async () => {
    const paid = (await place([TIRAMISU]).expect(201)).body.id;
    await pay(paid, TEST_CARDS.SUCCESS).expect(201);
    expect((await cancel(paid).expect(409)).body.code).toBe('ORDER_NOT_CANCELLABLE');

    const waiting = (await place([TIRAMISU]).expect(201)).body.id;
    await pay(waiting, TEST_CARDS.TIMEOUT).expect(202);
    expect((await cancel(waiting).expect(409)).body.code).toBe('PAYMENT_IN_PROGRESS');
  });

  it('INT-T21: lịch sử ghi trạng thái cũ, mới, người thực hiện; không lộ người thực hiện cho khách (AC-12.4)', async () => {
    const { id } = (await place([TIRAMISU]).expect(201)).body;
    await pay(id, TEST_CARDS.SUCCESS).expect(201);
    await request(server()).patch(`/api/v1/staff/orders/${id}/status`).set('Authorization', staff.token).send({ status: 'PREPARING' }).expect(200);

    expect(await events(id)).toEqual([
      { fromStatus: null, status: 'PENDING_PAYMENT', actorId: customer.id, reason: null },
      { fromStatus: 'PENDING_PAYMENT', status: 'PAID', actorId: null, reason: null },
      { fromStatus: 'PAID', status: 'PREPARING', actorId: staff.id, reason: null },
    ]);
    const view = await request(server()).get(`/api/v1/orders/${id}`).set('Authorization', customer.token).expect(200);
    expect(JSON.stringify(view.body)).not.toContain(staff.id);
  });

  it('INT-T22: đơn tự hủy nêu đúng lý do: hết giờ giữ món hoặc thanh toán lỗi 3 lần (BR-08, BR-09)', async () => {
    const late = (await place([TIRAMISU]).expect(201)).body.id;
    await prisma.order.update({ where: { id: late }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await app.get(OrdersService).expireOverdue();
    const failed = (await place([TIRAMISU]).expect(201)).body.id;
    for (let i = 0; i < 3; i += 1) await pay(failed, TEST_CARDS.DECLINED).expect(402);

    expect((await events(late)).at(-1)).toEqual({ fromStatus: 'PENDING_PAYMENT', status: 'CANCELLED', actorId: null, reason: 'EXPIRED' });
    expect((await events(failed)).at(-1)).toMatchObject({ status: 'CANCELLED', reason: 'PAYMENT_FAILED' });
  });

  it('INT-T23: nhiều đơn cùng món nhưng khác thứ tự đặt và hủy đồng thời không bị deadlock (BR-07)', async () => {
    for (let round = 0; round < 5; round += 1) {
      const placed = await Promise.all(
        Array.from({ length: 8 }, (_, i) => place(i % 2 ? [TIRAMISU, CROISSANT] : [CROISSANT, TIRAMISU])),
      );
      expect(placed.map((r) => r.status)).toEqual(Array(8).fill(201));
      const cancelled = await Promise.all(placed.map((r) => cancel(r.body.id)));
      expect(cancelled.map((r) => r.status)).toEqual(Array(8).fill(200));
    }
    expect(await stock(TIRAMISU)).toBe(100);
    expect(await stock(CROISSANT)).toBe(100);
  });
});
