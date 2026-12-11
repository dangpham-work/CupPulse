import { Inject, Injectable, Optional } from '@nestjs/common';
import type { PaymentFailReason } from '@brewlite/shared';
import { PrismaService } from '../../prisma/prisma.service';

export type GatewayOutcome =
  | { state: 'SUCCEEDED' }
  | { state: 'FAILED'; reason: PaymentFailReason }
  | { state: 'PENDING' };

/** NOT_FOUND: cổng chưa từng nhận giao dịch này, tức là chắc chắn chưa trừ tiền. */
export type GatewayStatus = GatewayOutcome | { state: 'NOT_FOUND' };

export interface GatewayRequest {
  method: 'CARD' | 'WALLET';
  amount: number;
  card?: { number: string };
  wallet?: { phone: string };
}

/** Cổng thanh toán (Payment Service). Bản thật sẽ hiện thực cùng giao diện này. `ref` = Payment.id, là khóa idempotent phía cổng. */
export interface PaymentGateway {
  charge(ref: string, request: GatewayRequest): Promise<GatewayOutcome>;
  status(ref: string): Promise<GatewayStatus>;
  /** Hoàn toàn bộ tiền của `ref`. Gọi lại nhiều lần vẫn chỉ hoàn một lần. */
  refund(ref: string): Promise<void>;
}

export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');
export const GATEWAY_CLOCK = Symbol('GATEWAY_CLOCK');
export const SETTLE_AFTER_MS = 5_000;

/**
 * Payment Service mô phỏng (ADR-005). Kết quả quyết định bằng số thẻ/ví thử, không cần mạng:
 *  4242…4242 thành công · 4000…0002 từ chối · 4000…9995 thiếu số dư · 4000…0119 chậm (PENDING, 5 giây sau thành công).
 *  Ví 0900000000 từ chối · 0900000001 chậm · số khác thành công.
 * Giao dịch lưu ở bảng mock_charges nên còn nguyên khi API khởi động lại. Không lưu và không ghi log số thẻ (BR-18).
 */
@Injectable()
export class MockGateway implements PaymentGateway {
  /** Số lần gọi charge, để test kiểm chứng "Payment Service chỉ được gọi một lần" (AC-06.2). */
  calls = 0;

  constructor(
    @Inject(PrismaService) private readonly db: Pick<PrismaService, 'mockCharge'>,
    @Optional() @Inject(GATEWAY_CLOCK) private readonly now: () => number = () => Date.now(),
  ) {}

  async charge(ref: string, request: GatewayRequest): Promise<GatewayOutcome> {
    this.calls += 1;
    const outcome = this.decide(request);
    // Cùng ref thì giữ giao dịch đầu tiên (update rỗng), giống cổng thật.
    const row = await this.db.mockCharge.upsert({
      where: { ref },
      update: {},
      create: {
        ref,
        amount: request.amount,
        result: outcome.state === 'FAILED' ? 'FAILED' : 'SUCCEEDED',
        failReason: outcome.state === 'FAILED' ? outcome.reason : null,
        settleAt: new Date(this.now() + (outcome.state === 'PENDING' ? SETTLE_AFTER_MS : 0)),
      },
    });
    return this.read(row);
  }

  async status(ref: string): Promise<GatewayStatus> {
    const row = await this.db.mockCharge.findUnique({ where: { ref } });
    return row ? this.read(row) : { state: 'NOT_FOUND' };
  }

  async refund(ref: string): Promise<void> {
    await this.db.mockCharge.updateMany({
      where: { ref, result: 'SUCCEEDED', refundedAt: null },
      data: { refundedAt: new Date(this.now()) },
    });
  }

  private read(row: { result: string; failReason: string | null; settleAt: Date }): GatewayOutcome {
    if (this.now() < row.settleAt.getTime()) return { state: 'PENDING' };
    if (row.result === 'SUCCEEDED') return { state: 'SUCCEEDED' };
    return { state: 'FAILED', reason: (row.failReason ?? 'CARD_DECLINED') as PaymentFailReason };
  }

  private decide(request: GatewayRequest): GatewayOutcome {
    if (request.method === 'WALLET') {
      const phone = request.wallet?.phone ?? '';
      if (phone === '0900000000') return { state: 'FAILED', reason: 'WALLET_DECLINED' };
      if (phone === '0900000001') return { state: 'PENDING' };
      return { state: 'SUCCEEDED' };
    }
    switch (request.card?.number.replace(/\s/g, '')) {
      case '4000000000000002':
        return { state: 'FAILED', reason: 'CARD_DECLINED' };
      case '4000000000009995':
        return { state: 'FAILED', reason: 'INSUFFICIENT_FUNDS' };
      case '4000000000000119':
        return { state: 'PENDING' };
      default:
        return { state: 'SUCCEEDED' };
    }
  }
}
