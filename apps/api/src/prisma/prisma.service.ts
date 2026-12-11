import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/** Prisma client dùng chung; kết nối lười ở truy vấn đầu tiên để API vẫn khởi động khi DB chậm. */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor() {
    // DB ở Supabase (ADR-010): một transaction đặt đơn có hơn 10 lượt truy vấn qua Internet, mặc định 2 s/5 s là quá sát.
    super({ transactionOptions: { maxWait: 10_000, timeout: 15_000 } });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
