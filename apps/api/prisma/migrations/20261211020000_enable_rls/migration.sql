-- Supabase mở Data API (REST) cho schema public. Bật RLS và không tạo policy nào = từ chối mọi truy cập qua Data API.
-- API NestJS kết nối bằng role sở hữu bảng nên không bị RLS chặn (ADR-010).
DO $$
DECLARE t TEXT;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
