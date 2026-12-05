import { loadEnvFile } from "node:process";
import { Wallet } from "ethers";

export function loadLocalEnvironment() {
  try {
    loadEnvFile();
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
  }
}

export function configuredIssuerWallet() {
  const key = process.env.IDENTITY_ISSUER_KEY;
  if (!key) return undefined;
  if (/^0x[0-9a-f]{64}$/i.test(key)) {
    try {
      return new Wallet(key);
    } catch {
      // Report invalid keys without including the configured value.
    }
  }
  throw new Error("IDENTITY_ISSUER_KEY must be a valid hex-encoded test private key.");
}
