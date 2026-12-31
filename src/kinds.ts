import type { Notification, Transaction } from "./apple";

export const KINDS = [
  "purchase", "subscribe", "trial", "renew", "upgrade", "refund", "refundReversed",
  "billing", "refundRequest", "refundDeclined", "cancel", "expire", "shared", "test", "other",
] as const;
export type Kind = (typeof KINDS)[number];

/** 手机没有另选时推送的种类 */
export const DEFAULT_KINDS: Kind[] = ["purchase", "subscribe", "trial", "renew", "upgrade", "refund", "billing", "refundRequest"];

/** 这些事件里的价格是真的收了钱或退了钱，其他的不显示金额 */
export const MONEY_KINDS: Kind[] = ["purchase", "subscribe", "renew", "upgrade", "refund", "refundReversed"];

export function kindOf({ notificationType: type, subtype }: Notification, transaction?: Transaction): Kind {
  switch (type) {
    case "ONE_TIME_CHARGE":
    case "SUBSCRIBED":
    case "DID_RENEW":
    case "OFFER_REDEEMED":
      // 家人共享和分配的名额也会发通知，但没有人付钱
      if (transaction?.inAppOwnershipType && transaction.inAppOwnershipType !== "PURCHASED") return "shared";
      if (type === "ONE_TIME_CHARGE") return "purchase";
      if (type === "DID_RENEW") return "renew";
      if (type === "OFFER_REDEEMED") return subtype === "UPGRADE" ? "upgrade" : "other";
      return transaction?.offerDiscountType === "FREE_TRIAL" ? "trial" : "subscribe";
    // 升级立即扣款；降级到下次续订才生效
    case "DID_CHANGE_RENEWAL_PREF": return subtype === "UPGRADE" ? "upgrade" : "other";
    case "DID_CHANGE_RENEWAL_STATUS": return subtype === "AUTO_RENEW_DISABLED" ? "cancel" : "other";
    case "DID_FAIL_TO_RENEW": return "billing";
    case "EXPIRED":
    case "GRACE_PERIOD_EXPIRED": return "expire";
    case "REFUND": return "refund";
    case "REFUND_REVERSED": return "refundReversed";
    case "CONSUMPTION_REQUEST": return "refundRequest";
    case "REFUND_DECLINED": return "refundDeclined";
    case "TEST": return "test";
    default: return "other";
  }
}
