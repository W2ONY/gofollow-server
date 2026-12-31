import { verify, X509Certificate } from "node:crypto";

/** Apple Root CA - G3，SHA-256 指纹 63343ABF…653E9179 */
const APPLE_ROOT = "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA==";

/** Apple 签发通知的证书才有的标记 */
const LEAF_MARK = "1.2.840.113635.100.6.11.1";
const INTERMEDIATE_MARK = "1.2.840.113635.100.6.2.1";

export interface Notification {
  notificationType: string;
  subtype?: string;
  notificationUUID: string;
  signedDate: number;
  data?: { appAppleId?: number; bundleId?: string; environment?: string; signedTransactionInfo?: string; signedRenewalInfo?: string; consumptionRequestReason?: string };
  summary?: { appAppleId?: number; bundleId?: string; environment?: string };
  appData?: { appAppleId?: number; bundleId?: string; environment?: string };
  externalPurchaseToken?: { appAppleId?: number; bundleId?: string };
  unclaimInfo?: { appAppleId?: number; bundleId?: string; environment?: string };
}

export interface Transaction {
  transactionId?: string;
  originalTransactionId?: string;
  bundleTransactionId?: string;
  productId?: string;
  price?: number;
  currency?: string;
  quantity?: number;
  storefront?: string;
  offerDiscountType?: string;
  inAppOwnershipType?: string;
  purchaseDate?: number;
  revocationDate?: number;
  revocationReason?: number;
}

export interface Renewal {
  gracePeriodExpiresDate?: number;
}

/** 签名不对，重试也不会变好 */
export class InvalidSignature extends Error {}

/**
 * 核对证书链和签名，通过后返回通知内容。`root` 只在本机测试时换成测试证书。
 * 只有内容确实不对才抛 InvalidSignature；其他错误原样抛出，由队列重试，免得程序出错时悄悄丢单。
 */
export function readNotification(jws: string, root = APPLE_ROOT): Notification {
  const anchor = new X509Certificate(Buffer.from(root, "base64"));
  const { signed, signature, payload, leaf, intermediate } = parse(jws);
  // 只信内置的根证书，不看对方带来的那一张
  if (!intermediate.verify(anchor.publicKey) || !leaf.verify(intermediate.publicKey)) throw new InvalidSignature("chain");
  if (!intermediate.ca || !extensions(intermediate.raw).has(INTERMEDIATE_MARK) || !extensions(leaf.raw).has(LEAF_MARK)) throw new InvalidSignature("purpose");
  // 按签名时间核对有效期：Apple 会重发几天前签好的通知
  for (const { validFrom, validTo } of [leaf, intermediate]) {
    if (!(payload.signedDate >= Date.parse(validFrom) && payload.signedDate <= Date.parse(validTo))) throw new InvalidSignature("expired");
  }
  // workerd 不接受直接传 KeyObject，要先转成 PEM
  const key = leaf.publicKey.export({ type: "spki", format: "pem" });
  if (signature.length !== 64 || !verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature)) throw new InvalidSignature("signature");
  if (typeof payload.notificationType !== "string" || typeof payload.notificationUUID !== "string") throw new InvalidSignature("payload");
  return payload;
}

function parse(jws: string) {
  const parts = jws.split(".");
  const [head, body, signature] = parts;
  if (parts.length !== 3 || !head || !body || !signature) throw new InvalidSignature("format");
  try {
    const header = decode<{ alg?: string; x5c?: string[] }>(head);
    if (header.alg !== "ES256" || header.x5c?.length !== 3) throw new InvalidSignature("header");
    const [leaf, intermediate] = header.x5c.map((text) => new X509Certificate(Buffer.from(text, "base64")));
    return { signed: Buffer.from(`${head}.${body}`), signature: Buffer.from(signature, "base64url"), payload: decode<Notification>(body), leaf: leaf!, intermediate: intermediate! };
  } catch (error) {
    throw error instanceof InvalidSignature ? error : new InvalidSignature(error instanceof Error ? error.message : "unreadable");
  }
}

/** 交易内容包在已经核对过签名的通知里，不用再核对一遍 */
export function readTransaction(notification: Notification): Transaction | undefined {
  const body = notification.data?.signedTransactionInfo?.split(".")[1];
  return body ? decode<Transaction>(body) : undefined;
}

/** 续订信息只有自动续期订阅的通知才带 */
export function readRenewal(notification: Notification): Renewal | undefined {
  const body = notification.data?.signedRenewalInfo?.split(".")[1];
  return body ? decode<Renewal>(body) : undefined;
}

function decode<T>(part: string): T {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as T;
}

/** 证书里所有扩展的编号 */
function extensions(der: Uint8Array): Set<string> {
  const certificate = children(der, element(der, 0))[0];
  const found = new Set<string>();
  if (!certificate) return found;
  // 扩展放在标签为 [3] 的一栏里
  const wrapper = children(der, certificate).find((item) => item.tag === 0xa3);
  const list = wrapper && children(der, wrapper)[0];
  for (const item of list ? children(der, list) : []) {
    const id = children(der, item)[0];
    if (id?.tag === 0x06) found.add(identifier(der.subarray(id.start, id.end)));
  }
  return found;
}

interface Element { tag: number; start: number; end: number }

function element(der: Uint8Array, offset: number): Element {
  const tag = der[offset], first = der[offset + 1];
  if (tag === undefined || first === undefined) throw new InvalidSignature("der");
  let start = offset + 2, length = first;
  if (first & 0x80) {
    const size = first & 0x7f;
    if (size === 0 || size > 3) throw new InvalidSignature("der");
    length = der.subarray(start, start + size).reduce((sum, byte) => sum * 256 + byte, 0);
    start += size;
  }
  if (start + length > der.length) throw new InvalidSignature("der");
  return { tag, start, end: start + length };
}

function children(der: Uint8Array, parent: Element): Element[] {
  const items: Element[] = [];
  for (let offset = parent.start; offset < parent.end; offset = items[items.length - 1]!.end) items.push(element(der, offset));
  return items;
}

function identifier(bytes: Uint8Array): string {
  const numbers: number[] = [];
  let value = 0;
  for (const byte of bytes) {
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) { numbers.push(value); value = 0; }
  }
  const first = numbers.shift() ?? 0;
  const top = Math.min(Math.floor(first / 40), 2);
  return [top, first - top * 40, ...numbers].join(".");
}
