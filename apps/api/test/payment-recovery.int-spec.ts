import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { TEST_CARDS } from '@brewlite/shared';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { OrdersService } from '../src/modules/orders/orders.service';
import { GATEWAY_CLOCK, MockGateway, PAYMENT_GATEWAY } from '../src/modules/payments/mock-gateway';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { PrismaService } from '../src/prisma/prisma.service';

/** Tình huống bất thường của thanh toán: bấm lại, đóng tab, API sập, tiền về muộn (INT-T10 → INT-T18; FR-05, FR-06, BR-08 → BR-11, BR-19). */
const TIRAMISU = '2d8f6c0a-0000-4000-8000-000000000012';
const uuid = () => crypto.randomUUID();
const MINUTE = 60_000;

describe('Payments – phục hồi và chống trừ tiền hai lần (INT)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let gateway: MockGateway;
  let payments: PaymentsService;
  let orders: OrdersService;
  let clock = Date.now();
  let token: string;
  let userId: string;
  const server = () => app.getHttpServer();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GATEWAY_CLOCK)
      .useValue(() => clock)
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    gateway = app.get(PAYMENT_GATEWAY);
    payments = app.get(PaymentsService);
    orders = app.get(OrdersService);
    const email = `rec-${Date.now()}@brewlite.test`;
    await request(server()).post('/api/v1/auth/register').send({ email, password: 'matkhau123', fullName: 'Khach Rec' }).expect(201);
    const login = await request(server()).post('/api/v1/auth/login').send({ email, password: 'matkhau123' }).expect(200);
    token = login.body.accessToken;
    userId = login.body.user.id;
  });

  afterAll(() => app.close());

  beforeEach(async () => {
    await prisma.product.update({ where: { id: TIRAMISU }, data: { stock: 10 } });
    gateway.calls = 0;
  });
  afterEach(() => jest.restoreAllMocks());

  const newOrder = async (): Promise<string> => {
    const res = await request(server())
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ productId: TIRAMISU, size: 'S', quantity: 2 }] })
      .expect(201);
    return res.body.id;
  };
  const pay = (orderId: string, key: string, card: string = TEST_CARDS.SUCCESS) =>
    request(server())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send({ orderId, method: 'CARD', card: { number: card, expMonth: 12, expYear: 2035, cvv: '123' } });
  const view = async (id: string) =>
    (await request(server()).get(`/api/v1/orders/${id}`).set('Authorization', `Bearer ${token}`).expect(200)).body;
  const stock = async () => (await prisma.product.findUniqueOrThrow({ where: { id: TIRAMISU } })).stock;
  const paymentsOf = (orderId: string) => prisma.payment.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });
  /** Giả lập thời gian trôi: lùi mốc tạo payment và khóa về quá khứ. */
  const age = async (orderId: string, key: string, ms: number) => {
    const createdAt = new Date(Date.now() - ms);
    await prisma.payment.updateMany({ where: { orderId }, data: { createdAt } });
    await prisma.idempotencyKey.updateMany({ where: { userId, key }, data: { createdAt } });
  };
  const expire = (id: string, ms = 1000) =>
    prisma.order.update({ where: { id }, data: { expiresAt: new Date(Date.now() - ms) } });

  it('INT-T10: đang có giao dịch chờ thì khóa mới nhận 409 PAYMENT_IN_PROGRESS, cổng chỉ bị gọi 1 lần', async () => {
    const id = await newOrder();
    await pay(id, uuid(), TEST_CARDS.TIMEOUT).expect(202);

    const second = await pay(id, uuid()).expect(409);

    expect(second.body.code).toBe('PAYMENT_IN_PROGRESS');
    expect(gateway.calls).toBe(1);
    expect((await view(id)).paymentState).toBe('PROCESSING');
    clock += 6_000;
    expect((await pay(id, uuid()).expect(409)).body.code).toBe('ORDER_ALREADY_PAID');
    expect(gateway.calls).toBe(1);
  });

  it('INT-T11: hai khóa khác nhau gửi đồng thời cho một đơn chỉ trừ tiền 1 lần (BR-10)', async () => {
    const id = await newOrder();

    const results = await Promise.all([pay(id, uuid()), pay(id, uuid()), pay(id, uuid())]);

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    expect(gateway.calls).toBe(1);
  });

  it('INT-T12: khách đóng tab, tác vụ nền vẫn chốt đơn PAID dù đã quá hạn giữ kho', async () => {
    const id = await newOrder();
    const key = uuid();
    await pay(id, key, TEST_CARDS.TIMEOUT).expect(202);
    await age(id, key, MINUTE);
    await expire(id);

    await orders.expireOverdue();
    expect((await view(id)).status).toBe('PENDING_PAYMENT'); // còn tiền đang chờ thì chưa hủy

    clock += 6_000;
    await payments.reconcilePending();

    expect((await view(id)).status).toBe('PAID');
    expect(await stock()).toBe(8);
    expect((await pay(id, key, TEST_CARDS.TIMEOUT).expect(201)).body.status).toBe('SUCCEEDED');
  });

  it('INT-T13: tiền về sau khi đơn đã hủy thì hoàn tiền đúng 1 lần và lưu REFUNDED (BR-19)', async () => {
    const id = await newOrder();
    const key = uuid();
    await pay(id, key, TEST_CARDS.TIMEOUT).expect(202);
    await age(id, key, 12 * MINUTE);
    await expire(id, 11 * MINUTE); // chờ quá 10 phút sau hạn: nhả kho
    await orders.expireOverdue();
    expect((await view(id)).status).toBe('CANCELLED');
    expect(await stock()).toBe(10);

    clock += 6_000;
    await payments.reconcilePending();
    await payments.reconcilePending();

    const [p] = await paymentsOf(id);
    expect(p).toMatchObject({ status: 'REFUNDED', failReason: 'ORDER_NOT_PAYABLE' });
    expect((await prisma.mockCharge.findUniqueOrThrow({ where: { ref: p.id } })).refundedAt).not.toBeNull();
    expect((await view(id)).paymentState).toBe('REFUNDED');
    const replay = await pay(id, key, TEST_CARDS.TIMEOUT).expect(409);
    expect(replay.body).toMatchObject({ code: 'ORDER_NOT_PAYABLE', details: { refunded: true } });
  });

  it('INT-T14: hoàn tiền lỗi thì giữ PENDING và lần quét sau thử lại', async () => {
    const id = await newOrder();
    const key = uuid();
    await pay(id, key, TEST_CARDS.TIMEOUT).expect(202);
    await age(id, key, MINUTE);
    await prisma.order.update({ where: { id }, data: { status: 'CANCELLED' } });
    clock += 6_000;
    jest.spyOn(gateway, 'refund').mockRejectedValueOnce(new Error('cổng lỗi'));

    await payments.reconcilePending();
    expect((await paymentsOf(id))[0].status).toBe('PENDING');
    await payments.reconcilePending();
    expect((await paymentsOf(id))[0].status).toBe('REFUNDED');
  });

  it('INT-T15: API khởi động lại không làm mất giao dịch đang chờ (cổng mô phỏng lưu DB)', async () => {
    const id = await newOrder();
    await pay(id, uuid(), TEST_CARDS.TIMEOUT).expect(202);
    const [p] = await paymentsOf(id);

    const restarted = new MockGateway(prisma, () => clock + 6_000);

    expect(await restarted.status(p.id)).toEqual({ state: 'SUCCEEDED' });
  });

  it('INT-T16: lỗi DB khi lưu phản hồi sau khi đã trừ tiền, gửi lại cùng khóa vẫn nhận 201 (AC-06.2)', async () => {
    const id = await newOrder();
    const key = uuid();
    jest.spyOn(payments as unknown as { store: () => Promise<void> }, 'store').mockRejectedValueOnce(new Error('rớt mạng'));
    await pay(id, key).expect(500);

    const again = await pay(id, key).expect(201);

    expect(again.body.status).toBe('SUCCEEDED');
    expect(gateway.calls).toBe(1);
  });

  it('INT-T17: API sập trước khi gọi cổng: khóa và giao dịch kẹt được giải phóng, không tính là lần thất bại của khách', async () => {
    const id = await newOrder();
    const key = uuid();
    jest.spyOn(gateway, 'charge').mockImplementationOnce(() => Promise.reject(new Error('sập')));
    await pay(id, key).expect(202); // không rõ kết quả thì không kết luận là thất bại
    await pay(id, key).expect(202);
    await age(id, key, MINUTE);

    const result = await pay(id, key).expect(402);

    expect(result.body.details.reason).toBe('GATEWAY_ERROR');
    for (let i = 0; i < 2; i += 1) await pay(id, uuid(), TEST_CARDS.DECLINED).expect(402);
    expect((await view(id)).status).toBe('PENDING_PAYMENT');
    await pay(id, uuid()).expect(201);

    // Khóa kẹt chưa kịp tạo payment nào: hết thời gian chờ thì dùng lại được ngay, không phải đợi 24 giờ.
    const other = await newOrder();
    const stuck = uuid();
    await pay(other, stuck, '4000000000000119').expect(202);
    const { requestHash } = await prisma.idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId, key: stuck } } });
    await prisma.payment.deleteMany({ where: { orderId: other } });
    await prisma.idempotencyKey.update({
      where: { userId_key: { userId, key: stuck } },
      data: { requestHash, statusCode: null, paymentId: null },
    });
    expect((await pay(other, stuck, TEST_CARDS.TIMEOUT).expect(409)).body.code).toBe('REQUEST_IN_PROGRESS');
    await age(other, stuck, MINUTE);
    await pay(other, stuck, TEST_CARDS.TIMEOUT).expect(202);
  });

  it('INT-T18: mọi bảng trong schema public đều bật RLS (Supabase Data API không đọc được)', async () => {
    const open = await prisma.$queryRaw<{ relname: string }[]>`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity`;
    expect(open).toEqual([]);
  });
});
