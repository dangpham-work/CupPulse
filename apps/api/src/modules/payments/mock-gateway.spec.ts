import { MockGateway } from './mock-gateway';

type Row = { ref: string; result: string; failReason: string | null; settleAt: Date; refundedAt: Date | null };

/** Bảng mock_charges trong bộ nhớ; hành vi với PostgreSQL thật kiểm ở INT-T10 → INT-T17. */
function fakeDb(): ConstructorParameters<typeof MockGateway>[0] {
  const rows = new Map<string, Row>();
  return {
    mockCharge: {
      upsert: async ({ where, create }: { where: { ref: string }; create: Row }) => {
        if (!rows.has(where.ref)) rows.set(where.ref, create);
        return rows.get(where.ref);
      },
      findUnique: async ({ where }: { where: { ref: string } }) => rows.get(where.ref) ?? null,
    },
  } as unknown as ConstructorParameters<typeof MockGateway>[0];
}

describe('MockGateway (UNIT – ADR-005, FR-05)', () => {
  const gateway = new MockGateway(fakeDb(), () => 1_000);
  const card = (number: string) => ({ method: 'CARD' as const, amount: 50000, card: { number } });
  const wallet = (phone: string) => ({ method: 'WALLET' as const, amount: 50000, wallet: { phone } });

  it('thẻ 4242… thành công', async () => {
    expect(await gateway.charge('p1', card('4242424242424242'))).toEqual({ state: 'SUCCEEDED' });
  });

  it('thẻ 4000…0002 bị từ chối CARD_DECLINED, 4000…9995 INSUFFICIENT_FUNDS', async () => {
    expect(await gateway.charge('p2', card('4000000000000002'))).toEqual({ state: 'FAILED', reason: 'CARD_DECLINED' });
    expect(await gateway.charge('p3', card('4000000000009995'))).toEqual({ state: 'FAILED', reason: 'INSUFFICIENT_FUNDS' });
  });

  it('ví 0900000000 bị từ chối, ví khác thành công', async () => {
    expect(await gateway.charge('p4', wallet('0900000000'))).toEqual({ state: 'FAILED', reason: 'WALLET_DECLINED' });
    expect(await gateway.charge('p5', wallet('0912345678'))).toEqual({ state: 'SUCCEEDED' });
  });

  it('thẻ 4000…0119 trả PENDING rồi chốt thành công sau 5 giây (AC-05.7)', async () => {
    let now = 1_000;
    const g = new MockGateway(fakeDb(), () => now);

    expect(await g.charge('p6', card('4000000000000119'))).toEqual({ state: 'PENDING' });
    expect(await g.status('p6')).toEqual({ state: 'PENDING' });
    now += 5_000;
    expect(await g.status('p6')).toEqual({ state: 'SUCCEEDED' });
  });

  it('đếm số lần gọi để kiểm chứng idempotency (AC-06.2)', async () => {
    const g = new MockGateway(fakeDb(), () => 0);

    await g.charge('p7', card('4242424242424242'));
    await g.charge('p8', card('4242424242424242'));

    expect(g.calls).toBe(2);
  });

  it('giao dịch chưa từng nhận trả NOT_FOUND; gọi lại cùng ref giữ kết quả đầu tiên', async () => {
    const g = new MockGateway(fakeDb(), () => 0);

    expect(await g.status('la')).toEqual({ state: 'NOT_FOUND' });
    await g.charge('p9', card('4000000000000002'));
    expect(await g.charge('p9', card('4242424242424242'))).toEqual({ state: 'FAILED', reason: 'CARD_DECLINED' });
  });
});
