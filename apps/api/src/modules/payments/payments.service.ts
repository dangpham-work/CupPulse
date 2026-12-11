import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  PAYMENT_FAIL_MESSAGES,
  cardBrand,
  validatePayment,
  type PaymentFailReason,
  type PaymentResponse,
} from '@brewlite/shared';
import { AppException } from '../../common/app-exception';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import type { CreatePaymentDto } from './dto/create-payment.dto';
import { PAYMENT_GATEWAY, type GatewayOutcome, type GatewayStatus, type PaymentGateway } from './mock-gateway';

const KEY_TTL_MS = 24 * 60 * 60 * 1000; // BR-11
const MAX_FAILED_ATTEMPTS = 3; // BR-09
/** Cộng thêm vào timeout của cổng: quá mốc này mà request chưa xong thì coi như API đã sập giữa chừng. */
const CRASH_MARGIN_MS = 5_000;
export const PAYMENT_TIMEOUT_MS = Symbol('PAYMENT_TIMEOUT_MS');
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAID_STATES = ['PAID', 'PREPARING', 'READY', 'COMPLETED'];

export interface PaymentHttpResult {
  status: number;
  body: unknown;
}

interface StoredKey {
  userId: string;
  key: string;
  statusCode: number | null;
  paymentId: string | null;
  createdAt: Date;
  responseBody: unknown;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Optional() @Inject(PAYMENT_TIMEOUT_MS) private readonly timeoutMs: number = 10_000,
  ) {}

  /** FR-05 + FR-06. Mọi kết quả của cổng thanh toán (201/402/202) được lưu theo Idempotency-Key để phát lại. */
  async pay(userId: string, rawKey: string | undefined, dto: CreatePaymentDto): Promise<PaymentHttpResult> {
    if (!rawKey || !UUID_V4.test(rawKey)) {
      throw new AppException('IDEMPOTENCY_KEY_REQUIRED', 'Thiếu hoặc sai header Idempotency-Key (UUID v4)', HttpStatus.BAD_REQUEST);
    }
    const key = rawKey.toLowerCase();
    const errors = validatePayment(dto);
    if (Object.keys(errors).length) {
      throw new AppException('VALIDATION_FAILED', 'Thông tin thanh toán không hợp lệ', HttpStatus.BAD_REQUEST, { fields: errors });
    }

    const requestHash = fingerprint(dto);
    const existing = await this.claim(userId, key, requestHash);
    if (existing) return this.replay(existing);

    try {
      const result = await this.process(userId, key, dto);
      await this.store(userId, key, result);
      return result;
    } catch (error) {
      // Chỉ nhả khóa khi chưa tạo payment, tức là chắc chắn chưa chạm cổng. Đã có payment thì giữ khóa:
      // gửi lại cùng khóa sẽ đọc kết quả từ payment đó, không trừ tiền lần hai.
      await this.prisma.idempotencyKey.deleteMany({ where: { userId, key, paymentId: null } });
      throw error;
    }
  }

  /** Tạo bản ghi khóa; nếu đã có thì trả bản ghi cũ (sau khi kiểm tra cùng nội dung). */
  private async claim(userId: string, key: string, requestHash: string): Promise<StoredKey | null> {
    try {
      await this.prisma.idempotencyKey.create({ data: { userId, key, requestHash } });
      return null;
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') throw error;
    }
    const found = await this.prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
    if (!found) return this.claim(userId, key, requestHash); // bị xóa giữa chừng, thử lại
    if (Date.now() - found.createdAt.getTime() > KEY_TTL_MS) {
      await this.prisma.idempotencyKey.deleteMany({ where: { userId, key } });
      return this.claim(userId, key, requestHash);
    }
    if (found.requestHash !== requestHash) {
      throw new AppException('IDEMPOTENCY_KEY_REUSED', 'Khóa này đã dùng cho một yêu cầu khác', HttpStatus.UNPROCESSABLE_ENTITY);
    }
    if (found.statusCode === null && !found.paymentId) {
      if (this.isStale(found.createdAt)) {
        // API sập trước khi kịp tạo payment: chưa trừ tiền, cho dùng lại khóa.
        await this.prisma.idempotencyKey.deleteMany({ where: { userId, key, paymentId: null, createdAt: found.createdAt } });
        return this.claim(userId, key, requestHash);
      }
      throw new AppException('REQUEST_IN_PROGRESS', 'Yêu cầu đang được xử lý', HttpStatus.CONFLICT);
    }
    return found;
  }

  private async replay(found: StoredKey): Promise<PaymentHttpResult> {
    if (found.statusCode !== null && found.statusCode !== HttpStatus.ACCEPTED) {
      return { status: found.statusCode, body: found.responseBody };
    }
    // PENDING (AC-05.7), hoặc request trước dừng giữa chừng sau khi tạo payment: lấy kết quả từ payment.
    const paymentId = found.paymentId ?? (found.responseBody as PaymentResponse).paymentId;
    const result = await this.resolvePending(paymentId);
    if (found.statusCode === null && result.status === HttpStatus.ACCEPTED && !this.isStale(found.createdAt)) {
      throw new AppException('REQUEST_IN_PROGRESS', 'Yêu cầu đang được xử lý', HttpStatus.CONFLICT);
    }
    await this.store(found.userId, found.key, result);
    return result;
  }

  private async process(userId: string, key: string, dto: CreatePaymentDto): Promise<PaymentHttpResult> {
    const owned = await this.prisma.order.findFirst({ where: { id: dto.orderId, userId } });
    if (!owned) throw new AppException('ORDER_NOT_FOUND', 'Không tìm thấy đơn hàng', HttpStatus.NOT_FOUND);

    // Giao dịch trước chưa rõ kết quả thì phải chốt nó trước, không được trừ tiền thêm lần nữa.
    const inFlight = await this.prisma.payment.findFirst({ where: { orderId: owned.id, status: 'PENDING' } });
    if (inFlight && (await this.resolvePending(inFlight.id)).status === HttpStatus.ACCEPTED) throw paymentInProgress();

    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: owned.id } });
    this.assertNotPaid(order.status);
    if (order.status !== 'PENDING_PAYMENT' || order.expiresAt.getTime() <= Date.now()) {
      if (order.status === 'PENDING_PAYMENT') await this.prisma.$transaction((tx) => this.orders.cancelAndRestock(tx, order.id, { reason: 'EXPIRED' }));
      throw notPayable();
    }

    const digits = dto.method === 'CARD' ? dto.card?.number.replace(/\s/g, '') : undefined;
    const payment = await this.openPayment(userId, key, order.id, {
      method: dto.method,
      amount: order.total, // BR-10: luôn bằng Order.total
      cardLast4: digits ? digits.slice(-4) : null,
      cardBrand: digits ? cardBrand(digits) : null,
    });

    const outcome = await this.callGateway(payment.id, {
      method: dto.method,
      amount: order.total,
      card: digits ? { number: digits } : undefined,
      wallet: dto.wallet,
    });
    return this.settle(payment.id, order.id, outcome);
  }

  /** Ghi payment PENDING và gắn vào khóa idempotency trong một transaction, TRƯỚC khi gọi cổng, để sập lúc nào cũng lần ra được. */
  private async openPayment(
    userId: string,
    key: string,
    orderId: string,
    data: { method: 'CARD' | 'WALLET'; amount: number; cardLast4: string | null; cardBrand: string | null },
  ): Promise<{ id: string }> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Khóa dòng đơn và kiểm tra lại: đơn có thể vừa bị hủy hoặc vừa được trả tiền bởi request khác.
        const locked = await tx.order.updateMany({
          where: { id: orderId, status: 'PENDING_PAYMENT', expiresAt: { gt: new Date() } },
          data: { updatedAt: new Date() },
        });
        if (locked.count === 0) {
          this.assertNotPaid((await tx.order.findUniqueOrThrow({ where: { id: orderId } })).status);
          throw notPayable();
        }
        const payment = await tx.payment.create({ data: { orderId, status: 'PENDING', ...data } });
        const linked = await tx.idempotencyKey.updateMany({
          where: { userId, key, paymentId: null },
          data: { paymentId: payment.id },
        });
        if (linked.count === 0) throw paymentInProgress();
        return payment;
      });
    } catch (error) {
      // Unique index payments_one_pending_per_order: request khác vừa mở giao dịch cho đơn này.
      if ((error as { code?: string }).code === 'P2002') throw paymentInProgress();
      throw error;
    }
  }

  private assertNotPaid(status: string): void {
    if (PAID_STATES.includes(status)) {
      throw new AppException('ORDER_ALREADY_PAID', 'Đơn đã được thanh toán', HttpStatus.CONFLICT);
    }
  }

  private isStale(createdAt: Date): boolean {
    return Date.now() - createdAt.getTime() > this.timeoutMs + CRASH_MARGIN_MS;
  }

  /** Đối soát: chốt mọi payment PENDING mà request gốc đã trả lời xong. Trả số giao dịch đã chốt. */
  async reconcilePending(): Promise<number> {
    const rows = await this.prisma.payment.findMany({
      where: { status: 'PENDING', createdAt: { lt: new Date(Date.now() - this.timeoutMs) } },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
      take: 100,
    });
    let settled = 0;
    for (const { id } of rows) {
      try {
        if ((await this.resolvePending(id)).status !== HttpStatus.ACCEPTED) settled += 1;
      } catch (error) {
        this.logger.error(`Không chốt được payment ${id}: ${String(error)}`); // một giao dịch lỗi không chặn các giao dịch khác
      }
    }
    return settled;
  }

  private async callGateway(ref: string, request: Parameters<PaymentGateway['charge']>[1]): Promise<GatewayOutcome> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<GatewayOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ state: 'PENDING' }), this.timeoutMs);
    });
    try {
      return await Promise.race([this.gateway.charge(ref, request), timeout]);
    } catch (error) {
      // Lỗi mạng không có nghĩa là chưa trừ tiền: để PENDING rồi hỏi lại cổng.
      this.logger.warn(`Cổng thanh toán lỗi khi xử lý payment ${ref}: ${String(error)}`);
      return { state: 'PENDING' };
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolvePending(paymentId: string): Promise<PaymentHttpResult> {
    const payment = await this.prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (payment.status === 'PENDING') {
      return this.settle(payment.id, payment.orderId, await this.askGateway(payment));
    }
    return this.fromPayment(payment.id, payment.status, payment.failReason);
  }

  private async askGateway(payment: { id: string; createdAt: Date }): Promise<GatewayOutcome> {
    let status: GatewayStatus;
    try {
      status = await this.gateway.status(payment.id);
    } catch (error) {
      this.logger.warn(`Không hỏi được cổng về payment ${payment.id}: ${String(error)}`);
      return { state: 'PENDING' };
    }
    if (status.state !== 'NOT_FOUND') return status;
    // Cổng chưa nhận: có thể request gốc vẫn đang trên đường; quá hạn chờ thì chắc chắn chưa trừ tiền.
    return this.isStale(payment.createdAt) ? { state: 'FAILED', reason: 'GATEWAY_ERROR' } : { state: 'PENDING' };
  }

  /** Ghi kết quả cổng vào DB và dựng phản hồi HTTP. Chạy trong transaction để Payment và Order luôn khớp nhau. */
  private async settle(paymentId: string, orderId: string, outcome: GatewayOutcome): Promise<PaymentHttpResult> {
    if (outcome.state === 'PENDING') return this.fromPayment(paymentId, 'PENDING', null);
    const result = await this.prisma.$transaction(async (tx) => {
      // Chỉ chốt khi payment còn PENDING, tránh hai request cùng chốt một payment.
      const claimed = await tx.payment.updateMany({
        where: { id: paymentId, status: 'PENDING' },
        data: {
          status: outcome.state,
          failReason: outcome.state === 'FAILED' ? outcome.reason : null,
        },
      });
      if (claimed.count === 0) {
        const current = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
        return this.fromPayment(current.id, current.status, current.failReason);
      }
      if (outcome.state === 'SUCCEEDED') {
        const paid = await tx.order.updateMany({ where: { id: orderId, status: 'PENDING_PAYMENT' }, data: { status: 'PAID' } });
        if (paid.count === 0) {
          // Đơn đã hủy trong lúc chờ cổng. Giữ PENDING tới khi hoàn tiền xong, để lỡ sập thì lần đối soát sau làm tiếp.
          await tx.payment.update({ where: { id: paymentId }, data: { status: 'PENDING' } });
          return null;
        }
        await tx.orderStatusEvent.create({ data: { orderId, fromStatus: 'PENDING_PAYMENT', status: 'PAID' } });
        return this.fromPayment(paymentId, 'SUCCEEDED', null);
      }
      // BR-09: lỗi của cổng (GATEWAY_ERROR) không tính vào số lần thất bại của khách.
      const failed = await tx.payment.count({ where: { orderId, status: 'FAILED', failReason: { not: 'GATEWAY_ERROR' } } });
      if (failed >= MAX_FAILED_ATTEMPTS) await this.orders.cancelAndRestock(tx, orderId, { reason: 'PAYMENT_FAILED' });
      return this.fromPayment(paymentId, 'FAILED', outcome.reason);
    });
    return result ?? this.refund(paymentId);
  }

  /** BR-19: cổng đã nhận tiền nhưng đơn không còn hiệu lực. */
  private async refund(paymentId: string): Promise<PaymentHttpResult> {
    try {
      await this.gateway.refund(paymentId);
    } catch (error) {
      this.logger.error(`Hoàn tiền payment ${paymentId} lỗi, sẽ thử lại: ${String(error)}`);
      return this.fromPayment(paymentId, 'PENDING', null);
    }
    await this.prisma.payment.updateMany({
      where: { id: paymentId, status: 'PENDING' },
      data: { status: 'REFUNDED', failReason: 'ORDER_NOT_PAYABLE' },
    });
    this.logger.warn(`Đã hoàn tiền payment ${paymentId} vì đơn không còn hiệu lực`);
    return this.fromPayment(paymentId, 'REFUNDED', null);
  }

  private fromPayment(paymentId: string, status: string, failReason: string | null): PaymentHttpResult {
    if (status === 'SUCCEEDED') {
      return {
        status: HttpStatus.CREATED,
        body: { paymentId, status: 'SUCCEEDED', orderStatus: 'PAID' } satisfies PaymentResponse,
      };
    }
    if (status === 'PENDING') {
      return {
        status: HttpStatus.ACCEPTED,
        body: { paymentId, status: 'PENDING', orderStatus: 'PENDING_PAYMENT' } satisfies PaymentResponse,
      };
    }
    if (status === 'REFUNDED') {
      return {
        status: HttpStatus.CONFLICT,
        body: {
          statusCode: HttpStatus.CONFLICT,
          code: 'ORDER_NOT_PAYABLE',
          message: 'Đơn đã bị hủy trước khi thanh toán xong. Tiền đã được hoàn lại.',
          details: { paymentId, refunded: true },
        },
      };
    }
    const reason = (failReason ?? 'CARD_DECLINED') as PaymentFailReason;
    return {
      status: HttpStatus.PAYMENT_REQUIRED,
      body: {
        statusCode: HttpStatus.PAYMENT_REQUIRED,
        code: 'PAYMENT_FAILED',
        message: PAYMENT_FAIL_MESSAGES[reason] ?? 'Thanh toán thất bại',
        details: { reason, paymentId },
      },
    };
  }

  private store(userId: string, key: string, result: PaymentHttpResult) {
    return this.prisma.idempotencyKey.updateMany({
      where: { userId, key },
      data: { statusCode: result.status, responseBody: result.body as object },
    });
  }
}

function paymentInProgress(): AppException {
  return new AppException('PAYMENT_IN_PROGRESS', 'Đơn đang có một giao dịch chờ kết quả', HttpStatus.CONFLICT);
}

function notPayable(): AppException {
  return new AppException('ORDER_NOT_PAYABLE', 'Đơn không còn có thể thanh toán', HttpStatus.CONFLICT);
}

/** Dấu vân tay nội dung yêu cầu (AC-06.3). Chỉ gồm 4 số cuối thẻ, không băm số thẻ đầy đủ (BR-18). */
function fingerprint(dto: CreatePaymentDto): string {
  const card = dto.card?.number.replace(/\s/g, '').slice(-4) ?? '';
  const wallet = dto.wallet?.phone ?? '';
  return createHash('sha256').update(JSON.stringify([dto.orderId, dto.method, card, wallet])).digest('hex');
}
