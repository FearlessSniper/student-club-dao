import { ethers } from "hardhat";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Identity as SemaphoreIdentity } from "@semaphore-protocol/identity";
import { getBytes, keccak256, Signature, toUtf8Bytes, Wallet } from "ethers";
import { configuredIssuerWallet, loadLocalEnvironment } from "../identity-provider/environment";

async function main() {
  loadLocalEnvironment();
  const [deployer, localRelayer] = await ethers.getSigners();
  const voteRelayer = process.env.VOTE_RELAYER_ADDRESS
    ? ethers.getAddress(process.env.VOTE_RELAYER_ADDRESS)
    : localRelayer?.address;
  if (!voteRelayer || voteRelayer === ethers.ZeroAddress) {
    throw new Error("Set VOTE_RELAYER_ADDRESS or configure a local relayer account.");
  }
  const configuredAddress = process.env.IDENTITY_ISSUER_ADDRESS;
  const issuerAddress = configuredAddress ? ethers.getAddress(configuredAddress) : undefined;
  const wallet = configuredIssuerWallet();
  if (issuerAddress && wallet && issuerAddress !== wallet.address) {
    throw new Error("IDENTITY_ISSUER_ADDRESS does not match IDENTITY_ISSUER_KEY.");
  }
  const demoIssuer = issuerAddress ?? wallet?.address;
  const issuer = demoIssuer ?? deployer.address;
  if (issuer === ethers.ZeroAddress) throw new Error("The issuer address must be nonzero.");
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;

  const Academic = await ethers.getContractFactory("AcademicYearRegistry");
  const academic = await Academic.deploy(deployer.address);
  await academic.waitForDeployment();
  await (await academic.createYear(2026, now - 3600, now + 365 * 24 * 3600)).wait();

  const Identity = await ethers.getContractFactory("IdentityRegistry");
  const identity = await Identity.deploy(deployer.address, "Web3 Club");
  await identity.waitForDeployment();
  await (await identity.registerIssuer(issuer)).wait();

  const Membership = await ethers.getContractFactory("Membership");
  const membership = await Membership.deploy(
    deployer.address,
    await academic.getAddress(),
    await identity.getAddress()
  );
  await membership.waitForDeployment();
  await (await identity.setMembershipConsumer(await membership.getAddress())).wait();

  const Verifier = await ethers.getContractFactory("SemaphoreVerifier");
  const verifier = await Verifier.deploy();
  await verifier.waitForDeployment();

  const Poseidon = await ethers.getContractFactory("PoseidonT3");
  const poseidon = await Poseidon.deploy();
  await poseidon.waitForDeployment();

  const Semaphore = await ethers.getContractFactory("Semaphore", {
    libraries: {
      "poseidon-solidity/PoseidonT3.sol:PoseidonT3": await poseidon.getAddress()
    }
  });
  const semaphore = await Semaphore.deploy(await verifier.getAddress());
  await semaphore.waitForDeployment();

  const Voting = await ethers.getContractFactory("Voting");
  const voting = await Voting.deploy(
    deployer.address,
    await academic.getAddress(),
    await membership.getAddress(),
    await semaphore.getAddress()
  );
  await voting.waitForDeployment();
  await (await voting.setVoteRelayer(voteRelayer)).wait();
  await (await membership.setVoting(await voting.getAddress())).wait();

  const Proposal = await ethers.getContractFactory("ProposalTreasury");
  const proposal = await Proposal.deploy(
    deployer.address,
    await academic.getAddress(),
    await membership.getAddress(),
    await voting.getAddress()
  );
  await proposal.waitForDeployment();
  await (await voting.setProposalContract(await proposal.getAddress())).wait();

  const deployment = {
    AcademicYearRegistry: await academic.getAddress(),
    IdentityRegistry: await identity.getAddress(),
    Membership: await membership.getAddress(),
    Semaphore: await semaphore.getAddress(),
    Voting: await voting.getAddress(),
    VoteRelayer: voteRelayer,
    ProposalTreasury: await proposal.getAddress(),
    deploymentBlock: await ethers.provider.getBlockNumber(),
    ...(demoIssuer ? { IdentityIssuer: issuer, chainId: (await ethers.provider.getNetwork()).chainId.toString() } : {})
  };

  if (process.env.DEMO_ACCOUNTS_FILE) {
    if (!wallet) throw new Error("DEMO_ACCOUNTS_FILE requires IDENTITY_ISSUER_KEY.");
    const accountDetails = [
      { name: "Alice", member: true },
      { name: "Bob", member: true },
      { name: "Guest", member: false }
    ];
    const walletKeysPath = process.env.DEMO_WALLETS_FILE ?? ".identity-data/demo-wallets.json";
    let walletKeys: string[];
    try {
      walletKeys = JSON.parse(readFileSync(walletKeysPath, "utf8")) as string[];
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") {
        throw error;
      }
      walletKeys = accountDetails.map(() => ethers.Wallet.createRandom().privateKey);
      mkdirSync(dirname(walletKeysPath), { recursive: true, mode: 0o700 });
      writeFileSync(walletKeysPath, `${JSON.stringify(walletKeys, null, 2)}\n`, { mode: 0o600 });
    }
    if (!Array.isArray(walletKeys) || walletKeys.length !== accountDetails.length ||
      walletKeys.some(key => typeof key !== "string" || !/^0x[0-9a-f]{64}$/i.test(key))) {
      throw new Error(`${walletKeysPath} must contain three valid demo wallet private keys.`);
    }
    const accounts = accountDetails.map((account, index) => ({
      ...account,
      wallet: new Wallet(walletKeys[index], ethers.provider)
    }));
    const [yearId, organisation, block] = await Promise.all([
      academic.currentYear() as Promise<bigint>,
      identity.organisation() as Promise<string>,
      ethers.provider.getBlock("latest")
    ]);
    if (!block) throw new Error("The local chain did not return a latest block.");
    const { endsAt } = await academic.getYear(yearId);
    const expiresAt = Math.min(block.timestamp + 86400, Number(endsAt));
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
    const seededAccounts = [];

    for (const [index, account] of accounts.entries()) {
      await (await deployer.sendTransaction({
        to: account.wallet.address,
        value: ethers.parseEther("100")
      })).wait();
      if (account.member) {
        const identityMessage = `Student Club DAO Semaphore identity v1\nWallet: ${ethers.getAddress(account.wallet.address)}\nSign to derive your voting identity. This does not authorize a transaction.`;
        const identitySignature = await account.wallet.signMessage(toUtf8Bytes(identityMessage));
        const semaphoreIdentity = new SemaphoreIdentity(getBytes(keccak256(Signature.from(identitySignature).serialized)));
        const attestation = {
          wallet: account.wallet.address,
          organisation,
          academicYear: yearId,
          subjectCommitment: semaphoreIdentity.commitment,
          nonce: BigInt(ethers.hexlify(ethers.randomBytes(32))),
          issuedAt: block.timestamp,
          expiresAt,
          issuer: wallet.address,
          schemaVersion: 1
        };
        const signature = await wallet.signTypedData(
          { name: "StudentClubDAO", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await identity.getAddress() },
          attestationTypes,
          attestation
        );
        await (await membership.connect(account.wallet).getFunction("join")(
          attestation,
          signature,
          ethers.encodeBytes32String(account.name)
        )).wait();
      }
      seededAccounts.push({
        name: account.name,
        address: account.wallet.address,
        privateKey: account.wallet.privateKey,
        member: account.member,
        balanceEth: "100"
      });
      console.log(`Demo wallet ${index + 1}: ${account.name} ${account.wallet.address}${account.member ? " (member)" : ""}`);
    }

    const accountsFile = process.env.DEMO_ACCOUNTS_FILE;
    mkdirSync(dirname(accountsFile), { recursive: true, mode: 0o700 });
    writeFileSync(accountsFile, `${JSON.stringify({
      chainId: 31337,
      rpcUrl: "http://127.0.0.1:8545",
      frontendUrl: process.env.IDENTITY_FRONTEND_ORIGIN,
      accounts: seededAccounts
    }, null, 2)}\n`, { mode: 0o600 });
  }

  const output = JSON.stringify(deployment, null, 2);
  if (demoIssuer) {
    const deploymentPath = process.env.IDENTITY_DEPLOYMENT ?? ".identity-data/deployment.json";
    mkdirSync(dirname(deploymentPath), { recursive: true, mode: 0o700 });
    writeFileSync(deploymentPath, `${output}\n`);
  }
  console.log(output);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
