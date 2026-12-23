import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 现做一套和 Apple 结构相同的测试证书：根、中间、签名用 */
export function makeCertificates() {
  const folder = mkdtempSync(join(tmpdir(), "gofollow-certs-"));
  const at = (name: string) => join(folder, name);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
  const der = (name: string) => openssl("x509", "-in", at(`${name}.pem`), "-outform", "DER").toString("base64");
  const issue = (name: string, signer: string, extensions: string) => {
    writeFileSync(at(`${name}.ext`), extensions);
    openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", at(`${name}.key`));
    openssl("req", "-new", "-key", at(`${name}.key`), "-subj", `/CN=${name}`, "-out", at(`${name}.csr`));
    openssl("x509", "-req", "-in", at(`${name}.csr`), "-CA", at(`${signer}.pem`), "-CAkey", at(`${signer}.key`), "-set_serial", "2", "-days", "30", "-extfile", at(`${name}.ext`), "-out", at(`${name}.pem`));
  };
  try {
    openssl("ecparam", "-name", "secp384r1", "-genkey", "-noout", "-out", at("root.key"));
    openssl("req", "-x509", "-new", "-key", at("root.key"), "-subj", "/CN=root", "-days", "30", "-out", at("root.pem"));
    issue("middle", "root", "basicConstraints=critical,CA:TRUE\n1.2.840.113635.100.6.2.1=DER:05:00\n");
    issue("leaf", "middle", "basicConstraints=critical,CA:FALSE\n1.2.840.113635.100.6.11.1=DER:05:00\n");
    // 同一个根签的，但不是通知用的证书
    issue("plain", "middle", "basicConstraints=critical,CA:FALSE\n");
    const key = (name: string) => openssl("pkcs8", "-topk8", "-nocrypt", "-in", at(`${name}.key`)).toString();
    return {
      TEST_ROOT: der("root"),
      TEST_CHAIN: JSON.stringify([der("leaf"), der("middle"), der("root")]),
      TEST_PLAIN_CHAIN: JSON.stringify([der("plain"), der("middle"), der("root")]),
      TEST_LEAF_KEY: key("leaf"),
      TEST_PLAIN_KEY: key("plain"),
    };
  } finally {
    rmSync(folder, { recursive: true });
  }
}
