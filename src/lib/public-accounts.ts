import { getAppBaseUrl } from "./link-payments";

export type PublicBankAccount = {
  id: string;
  account_name: string;
  bank_name: string | null;
  account_number: string | null;
  currency: string;
  icon_url: string | null;
  account_type: string;
};

export function buildPublicAccountsLink(branchId: string, origin?: string) {
  const baseUrl = getAppBaseUrl(origin);
  return `${baseUrl}/accounts/${encodeURIComponent(branchId)}`;
}

export function buildAccountsQrCodeUrl(value: string) {
  return `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(value)}`;
}
