import { readFileSync } from "node:fs";
import { getAddress, isAddress, JsonRpcProvider, Wallet, ZeroAddress } from "ethers";
import { createIdentityProvider } from "./app";
import { AttestationIssuer } from "./attestations";
import { configuredIssuerWallet, loadLocalEnvironment } from "./environment";
import { ProposalChain } from "./proposals";
import { openReviewDatabase } from "./store";

function requiredEnvironment(name: string) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Set ${name} in .env before starting the identity provider.`);
  return value;
}

async function main() {
  loadLocalEnvironment();
  const port = Number(process.env.IDENTITY_PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("IDENTITY_PORT must be a port between 1 and 65535.");
  }
  const reviewerUsername = process.env.IDENTITY_REVIEWER_USERNAME || "reviewer";
  const reviewerPassword = requiredEnvironment("IDENTITY_REVIEWER_PASSWORD");
  const signer = configuredIssuerWallet();
  if (!signer) throw new Error("Set IDENTITY_ISSUER_KEY in .env before starting the identity provider.");
  const deploymentPath = process.env.IDENTITY_DEPLOYMENT ?? ".identity-data/deployment.json";
  const deployment = JSON.parse(readFileSync(deploymentPath, "utf8")) as {
    AcademicYearRegistry: string;
    IdentityRegistry: string;
    IdentityIssuer: string;
    Membership: string;
    Voting: string;
    Semaphore: string;
    ProposalTreasury: string;
    VoteRelayer: string;
    chainId: string;
    deploymentBlock?: number;
  };
  if (!isAddress(deployment.VoteRelayer) || getAddress(deployment.VoteRelayer) === ZeroAddress) {
    throw new Error("The deployment file must contain a valid VoteRelayer address.");
  }
  if (deployment.IdentityIssuer !== signer.address) {
    throw new Error("The issuer key does not match the registered test issuer in the deployment file.");
  }

  const provider = new JsonRpcProvider(process.env.IDENTITY_RPC_URL ?? "http://127.0.0.1:8545");
  try {
    const { chainId } = await provider.getNetwork();
    if (chainId.toString() !== deployment.chainId) {
      throw new Error("The RPC chain ID does not match the deployment file.");
    }
    const relayer = process.env.VOTE_RELAYER_PRIVATE_KEY
      ? new Wallet(process.env.VOTE_RELAYER_PRIVATE_KEY, provider)
      : await provider.getSigner(deployment.VoteRelayer);
    if (getAddress(await relayer.getAddress()) !== getAddress(deployment.VoteRelayer)) {
      throw new Error("The vote relayer key does not match VoteRelayer in the deployment file.");
    }
    const issuer = new AttestationIssuer(provider, deployment.AcademicYearRegistry, deployment.IdentityRegistry, signer, deployment.Membership);
    const daoAddresses = [
      deployment.AcademicYearRegistry,
      deployment.IdentityRegistry,
      deployment.Membership,
      deployment.Voting,
      deployment.Semaphore,
      deployment.ProposalTreasury
    ];
    const proposals = daoAddresses.every(Boolean) &&
      await provider.getCode(deployment.ProposalTreasury) !== "0x"
      ? new ProposalChain(provider, deployment, chainId, relayer, deployment.deploymentBlock ?? 0)
      : undefined;
    const databasePath = process.env.IDENTITY_DATABASE ?? ".identity-data/reviews.sqlite";
    const database = openReviewDatabase(databasePath);
    const origin = process.env.IDENTITY_PROVIDER_ORIGIN ?? `http://127.0.0.1:${port}`;
    const frontendOrigin = process.env.IDENTITY_FRONTEND_ORIGIN ?? "http://127.0.0.1:4173";
    const app = createIdentityProvider({
      database, origin, frontendOrigin, reviewerUsername, reviewerPassword, issuer, proposals
    });
    let stopVoteKeeper = () => {};
    const server = app.listen(port, "127.0.0.1", () => {
      console.log(`Student identity provider at ${origin} (frontend CORS origin: ${frontendOrigin})`);
      stopVoteKeeper = proposals?.startVoteKeeper() ?? (() => {});
    });
    server.once("error", error => {
      stopVoteKeeper();
      database.close();
      provider.destroy();
      console.error(error.message);
      process.exitCode = 1;
    });
    const stop = () => {
      stopVoteKeeper();
      server.close(() => {
        database.close();
        provider.destroy();
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    provider.destroy();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The identity provider could not start.");
  process.exitCode = 1;
});
