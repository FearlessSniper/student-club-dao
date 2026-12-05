import { randomBytes } from "node:crypto";
import { Contract, Provider, Signer, encodeBytes32String, getAddress, isError, toQuantity } from "ethers";
import { ProviderError } from "./errors";
import type { Review } from "./store";

export const SEMAPHORE_FIELD_SIZE = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const ATTESTATION_LIFETIME = 86400n;

function checkChainClock(expiresAt: bigint, chainTimestamp: bigint) {
  if (chainTimestamp <= expiresAt && expiresAt < BigInt(Math.floor(Date.now() / 1000))) {
    throw new ProviderError(503, "The local chain timestamp is stale. Mine a block and try again.");
  }
}

const attestationTypes = {
  Attestation: [
    { name: "wallet", type: "address" },
    { name: "organisation", type: "bytes32" },
    { name: "academicYear", type: "uint256" },
    { name: "subjectCommitment", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "issuer", type: "address" },
    { name: "schemaVersion", type: "uint16" }
  ]
};

export interface SignedAttestation {
  attestation: {
    wallet: string;
    organisation: string;
    academicYear: string;
    subjectCommitment: string;
    nonce: string;
    issuedAt: string;
    expiresAt: string;
    issuer: string;
    schemaVersion: number;
  };
  signature: string;
}

export class AttestationIssuer {
  private readonly years: Contract;
  private readonly registry: Contract;
  private readonly membership?: Contract;

  constructor(
    private readonly provider: Provider,
    yearRegistryAddress: string,
    private readonly registryAddress: string,
    private readonly signer: Signer,
    membershipAddress?: string
  ) {
    this.years = new Contract(getAddress(yearRegistryAddress), [
      "function currentYear() view returns (uint256)",
      "function getYear(uint256) view returns (uint64 startsAt, uint64 endsAt, bool closed)"
    ], provider);
    this.registry = new Contract(getAddress(registryAddress), [
      "function organisation() view returns (bytes32)",
      "function isIssuerActive(address) view returns (bool)",
      "function usedNonce(address, uint256) view returns (bool)",
      `function verifyAttestation(
        (address wallet, bytes32 organisation, uint256 academicYear, uint256 subjectCommitment, uint256 nonce,
          uint64 issuedAt, uint64 expiresAt, address issuer, uint16 schemaVersion) attestation,
        bytes signature, uint256 chainId, uint256 walletYear
      ) view returns (bool)`
    ], provider);
    if (membershipAddress) {
      const fields = attestationTypes.Attestation.map(({ type, name }) => `${type} ${name}`).join(", ");
      this.membership = new Contract(membershipAddress, [
        "function getMembership(address wallet, uint256 yearId) view returns (uint8 status, uint64 joinedAt, uint64 leftAt, bytes32 usernameHandle)",
        `function join((${fields}) attestation, bytes signature, bytes32 usernameHandle)`
      ], provider);
    }
  }

  async membershipStatus(wallet: string, yearId: string) {
    if (!this.membership) return undefined;
    const { status } = await this.membership.getMembership(wallet, yearId);
    return Number(status);
  }

  async joinTransaction(review: Review, upload: unknown, usernameHandle: string) {
    if (!this.membership) throw new ProviderError(503, "DAO membership is unavailable.");
    if (!review.attestation) throw new ProviderError(409, "Wait for the reviewer to issue your attestation.");
    const issued = JSON.parse(review.attestation) as SignedAttestation;
    const file = upload as Partial<SignedAttestation> | null;
    if (file?.signature !== issued.signature || Object.entries(issued.attestation).some(([key, value]) =>
      file?.attestation?.[key as keyof SignedAttestation["attestation"]] !== value
    )) {
      throw new ProviderError(400, "Upload the latest attestation downloaded for this wallet.");
    }
    if (await this.membershipStatus(review.wallet, review.yearId) !== 0) {
      throw new ProviderError(409, "This wallet already has a membership record for this academic year.");
    }
    const { attestation, signature } = await this.deliver(review);
    const transaction = {
      from: review.wallet,
      to: await this.membership.getAddress(),
      data: this.membership.interface.encodeFunctionData("join", [
        attestation, signature, encodeBytes32String(usernameHandle)
      ])
    };
    try {
      await this.provider.call({ ...transaction, blockTag: "pending" });
    } catch (error) {
      if (isError(error, "CALL_EXCEPTION")) {
        if (error.reason === "Handle taken") {
          throw new ProviderError(409, "That public username is already taken. Choose another.");
        }
        throw new ProviderError(409, "The DAO could not accept this attestation. Refresh and check your membership.");
      }
      throw error;
    }
    return { transaction, chainId: toQuantity((await this.provider.getNetwork()).chainId) };
  }

  async currentYear() {
    try {
      const block = await this.provider.getBlock("latest");
      if (!block) throw new Error("The RPC did not return a block.");
      const blockTag = block.number;
      const yearId: bigint = await this.years.currentYear({ blockTag });
      const { endsAt }: { endsAt: bigint } = await this.years.getYear(yearId, { blockTag });
      return { id: yearId.toString(), issuedAt: BigInt(block.timestamp), endsAt, blockTag };
    } catch {
      throw new ProviderError(503, "The chain has no available active academic year.");
    }
  }

  async issue(review: Review) {
    if (review.status !== "approved") throw new ProviderError(409, "Approve the review before issuing an attestation.");
    try {
      const year = await this.currentYear();
      if (review.yearId !== year.id || year.issuedAt >= year.endsAt) {
        throw new ProviderError(409, "This review is outside its academic year.");
      }
      const issuer = await this.signer.getAddress();
      const { chainId } = await this.provider.getNetwork();
      const block = { blockTag: year.blockTag };
      if (!await this.registry.isIssuerActive(issuer, block)) {
        throw new ProviderError(503, "The configured issuer is inactive on the chain.");
      }
      if (review.attestation) {
        const previous = JSON.parse(review.attestation) as SignedAttestation;
        if (await this.registry.usedNonce(previous.attestation.issuer, previous.attestation.nonce, block)) {
          throw new ProviderError(409, "This attestation has already been used.");
        }
        // Respect an unexpired credential even if its issuer was rotated out and could be reactivated.
        const previousExpiry = BigInt(previous.attestation.expiresAt);
        if (previousExpiry >= year.issuedAt) {
          checkChainClock(previousExpiry, year.issuedAt);
          if (await this.verify(previous, chainId, year.id, year.blockTag)) return previous;
          throw new ProviderError(409, "The previous attestation is unavailable and has yet to expire.");
        }
      }

      const requestedExpiry = year.issuedAt + ATTESTATION_LIFETIME;
      const expiresAt = requestedExpiry < year.endsAt ? requestedExpiry : year.endsAt;
      checkChainClock(expiresAt, year.issuedAt);
      const attestation = {
        wallet: review.wallet,
        organisation: await this.registry.organisation(block) as string,
        academicYear: year.id,
        subjectCommitment: review.subjectCommitment,
        nonce: BigInt(`0x${randomBytes(32).toString("hex")}`).toString(),
        issuedAt: year.issuedAt.toString(),
        expiresAt: expiresAt.toString(),
        issuer,
        schemaVersion: 1
      };
      const signature = await this.signer.signTypedData(
        { name: "StudentClubDAO", version: "1", chainId, verifyingContract: this.registryAddress },
        attestationTypes,
        attestation
      );
      return { attestation, signature };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(503, "The attestation could not be signed. Check the chain and issuer configuration.");
    }
  }

  async deliver(review: Review) {
    if (!review.attestation) throw new ProviderError(409, "An attestation has yet to be issued for this review.");
    const signed = JSON.parse(review.attestation) as SignedAttestation;
    const year = await this.currentYear();
    if (review.yearId !== year.id) throw new ProviderError(409, "This attestation is for an earlier academic year.");
    checkChainClock(BigInt(signed.attestation.expiresAt), year.issuedAt);
    try {
      const { chainId } = await this.provider.getNetwork();
      if (await this.verify(signed, chainId, year.id, year.blockTag)) return signed;
    } catch {
      throw new ProviderError(503, "The chain could not verify this attestation.");
    }
    throw new ProviderError(409, "This attestation is expired, revoked, or already used.");
  }

  private verify(signed: SignedAttestation, chainId: bigint, yearId: string, blockTag: number) {
    return this.registry.verifyAttestation(signed.attestation, signed.signature, chainId, yearId, { blockTag });
  }
}
