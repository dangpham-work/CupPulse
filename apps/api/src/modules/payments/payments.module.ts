import { Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { GATEWAY_CLOCK, MockGateway, PAYMENT_GATEWAY } from './mock-gateway';
import { PaymentsController } from './payments.controller';
import { PAYMENT_TIMEOUT_MS, PaymentsService } from './payments.service';

const RECONCILE_EVERY_MS = 15_000;

@Module({
  imports: [OrdersModule],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    { provide: GATEWAY_CLOCK, useValue: () => Date.now() },
    { provide: PAYMENT_GATEWAY, useClass: MockGateway },
    { provide: PAYMENT_TIMEOUT_MS, useValue: Number(process.env.PAYMENT_TIMEOUT_MS ?? 10_000) },
  ],
})
export class PaymentsModule implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly logger = new Logger(PaymentsModule.name);

  constructor(private readonly payments: PaymentsService) {}

  /** Đối soát giao dịch treo để không phụ thuộc việc khách còn mở trình duyệt. Tắt khi test (NODE_ENV=test). */
  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.reconcile(), RECONCILE_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async reconcile(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const n = await this.payments.reconcilePending();
      if (n > 0) this.logger.log(`Đã chốt ${n} giao dịch treo`);
    } catch (e) {
      this.logger.error(`Lỗi đối soát thanh toán: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }
}
