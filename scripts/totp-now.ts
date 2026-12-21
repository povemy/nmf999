// Dev-only: compute the CURRENT TOTP code for a seeded admin so the sandbox
// operator can complete the MFA login in the browser preview. Uses the same
// lib functions the verify route uses. Never prints the secret itself.
import { PrismaClient } from "@prisma/client";
import { createHmac } from "node:crypto";
import { base32Decode, decryptSecret } from "../src/lib/mfa";

const db = new PrismaClient();

function hotp(secret: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const digest = createHmac("sha1", secret).update(buf).digest();
  const offset = digest[digest.length - 1] & 0xf;
  const code = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(code % 1_000_000).padStart(6, "0");
}

async function main() {
  const email = process.argv[2] ?? "admin@nomofee.io";
  const admin = await db.adminUser.findUnique({ where: { email } });
  if (!admin) throw new Error("admin not found");
  const mfa = await db.adminMfaEnrollment.findFirst({ where: { adminId: admin.id } });
  if (!mfa) throw new Error("no enrollment");
  const secretB32 = decryptSecret(mfa.secretEnc);
  const secret = base32Decode(secretB32);
  const counter = Math.floor(Date.now() / 30_000);
  const valid = [hotp(secret, counter - 1), hotp(secret, counter), hotp(secret, counter + 1)];
  console.log(JSON.stringify({ email, now: valid[1], window: valid }));
  await db.$disconnect();
}

main().catch((e) => {
  console.error(String(e).slice(0, 400));
  process.exit(1);
});
