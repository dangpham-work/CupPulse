-- AC-12.4: lịch sử đơn ghi trạng thái cũ, người thực hiện và lý do hủy. Cột cho phép NULL nên dữ liệu cũ giữ nguyên.
CREATE TYPE "CancelReason" AS ENUM ('CUSTOMER', 'EXPIRED', 'PAYMENT_FAILED');

ALTER TABLE "order_status_events"
  ADD COLUMN "from_status" "OrderStatus",
  ADD COLUMN "actor_id" UUID,
  ADD COLUMN "reason" "CancelReason";

ALTER TABLE "order_status_events" ADD CONSTRAINT "order_status_events_actor_id_fkey"
  FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
