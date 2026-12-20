/** 仅用于本机测试账本。金额使用币种的最小单位，和生成积分分列。 */
export interface BillingPack {
  credits: number;
  amount: number;
  currency: string;
}
export interface BillingAccount {
  credits: number;
  ledger: { reference: string; action: string; amount: number; created_at: number }[];
}
export interface BillingOverview {
  pack: BillingPack | null;
  orders: (BillingPack & { id: string; owner: string; paid: boolean; refundStatus: string | null })[];
  jobs: { id: string; status: string; credits: number }[];
  ledger: BillingAccount['ledger'];
  budget: { day: string; used: number }[];
  audit: { id: number; actor: string; action: string; target: string }[];
}
export function localBillingPreview(url: URL): boolean {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.searchParams.get('billing') === 'test';
}
