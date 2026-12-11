-- Trạng thái hoàn tiền (BR-19).
ALTER TYPE "PaymentStatus" ADD VALUE 'REFUNDED';

-- Khóa idempotency nhớ payment đã tạo để phục hồi khi API sập giữa chừng.
ALTER TABLE "idempotency_keys" ADD COLUMN "payment_id" UUID;

-- Sổ giao dịch của cổng mô phỏng (trước đây nằm trong RAM, mất khi API khởi động lại).
CREATE TABLE "mock_charges" (
    "ref" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "result" "PaymentStatus" NOT NULL,
    "fail_reason" TEXT,
    "settle_at" TIMESTAMP(3) NOT NULL,
    "refunded_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mock_charges_pkey" PRIMARY KEY ("ref")
);

-- Payment PENDING cũ thuộc về cổng trong RAM: deploy bản này là khởi động lại nên kết quả đã mất, không thể chốt.
-- Đóng lại để tạo được unique index bên dưới.
UPDATE "payments" SET "status" = 'FAILED', "fail_reason" = 'GATEWAY_ERROR' WHERE "status" = 'PENDING';

CREATE INDEX "payments_status_created_at_idx" ON "payments"("status", "created_at");

-- BR-10: mỗi đơn chỉ có 1 giao dịch đang chờ, nên không thể trừ tiền hai lần dù dùng hai Idempotency-Key.
CREATE UNIQUE INDEX "payments_one_pending_per_order" ON "payments" ("order_id") WHERE "status" = 'PENDING';
