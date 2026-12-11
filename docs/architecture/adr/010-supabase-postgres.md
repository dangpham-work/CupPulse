# ADR-010: Lưu dữ liệu trên Supabase PostgreSQL

- **Trạng thái:** Chấp nhận. Thay phần "PostgreSQL" của [ADR-009](009-deployment-vercel-render.md); phần Vercel, Render API và GHCR giữ nguyên.
- **Ngày:** 2026-12-11
- **Liên quan:** NFR-07, BR-18, ADR-004, INT-T18

## Bối cảnh

Render PostgreSQL gói free hết hạn sau 30 ngày (R1) nên không giữ được dữ liệu lâu dài. Cần nơi lưu dữ liệu đơn hàng và thanh toán bền hơn, xem được qua giao diện web.

## Quyết định

- Dùng Supabase **chỉ như PostgreSQL**. Prisma, migration và JWT của API giữ nguyên; không dùng Supabase Auth hay `supabase-js`.
- API kết nối qua **Session pooler, cổng 5432**: Supabase khuyên dùng cho server chạy liên tục trên mạng IPv4, và chạy được `prisma migrate deploy`.
- Bật **RLS trên mọi bảng, không tạo policy**: Data API của Supabase không đọc được dòng nào. API không bị chặn vì kết nối bằng role sở hữu bảng. INT-T18 báo lỗi nếu bảng mới quên bật RLS.
- Tắt Data API, bật **SSL enforcement** và **Network Restrictions** chỉ cho IP của API, để đạt NFR-07 ("chỉ cho phép kết nối TLS từ API").

## Phương án đã cân nhắc

| Phương án | Lý do không chọn |
|---|---|
| Giữ Render PostgreSQL | Gói free mất DB sau 30 ngày; gói trả phí tốn tiền hằng tháng |
| Transaction pooler (6543) | Dành cho serverless; Prisma phải tắt prepared statement, không chạy được migration |
| Web gọi thẳng Supabase bằng `supabase-js` | Bỏ qua việc tính giá, trừ kho, idempotency ở server (BR-05, BR-07, BR-11) |

## Hệ quả

- (+) Dữ liệu không mất khi deploy lại hoặc sau 30 ngày; xem được bằng Table Editor.
- (−) DB có địa chỉ public. An toàn phụ thuộc vào ba thiết lập ở trên, phải làm tay trong dashboard.
- (−) API và DB nằm ở hai nhà cung cấp nên mỗi truy vấn chậm hơn mạng nội bộ; chọn region Singapore cho cả hai.

## Nguồn (xem 2026-12-11)

[Connecting to Postgres](https://supabase.com/docs/guides/database/connecting-to-postgres) · [Prisma](https://supabase.com/docs/guides/database/prisma) · [Network Restrictions](https://supabase.com/docs/guides/platform/network-restrictions) · [Securing your API](https://supabase.com/docs/guides/api/securing-your-api)
