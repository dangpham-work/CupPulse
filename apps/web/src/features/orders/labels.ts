import type { CancelReason, OrderStatus } from '@brewlite/shared';

export const STATUS_LABEL: Record<OrderStatus, string> = {
  PENDING_PAYMENT: 'Chờ thanh toán',
  PAID: 'Đã thanh toán',
  PREPARING: 'Đang pha chế',
  READY: 'Sẵn sàng nhận',
  COMPLETED: 'Hoàn tất',
  CANCELLED: 'Đã hủy',
};

export const CANCEL_REASON: Record<CancelReason, string> = {
  CUSTOMER: 'Bạn đã hủy đơn này.',
  EXPIRED: 'Đơn tự hủy vì đã hết 15 phút giữ món mà chưa thanh toán.',
  PAYMENT_FAILED: 'Đơn bị hủy vì thanh toán không thành công 3 lần.',
};

export const isFinal = (status: OrderStatus | undefined): boolean => status === 'COMPLETED' || status === 'CANCELLED';

export function formatTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())} ${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}
