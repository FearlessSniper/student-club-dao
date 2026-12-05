import {
  Contract, decodeBytes32String, formatEther, Interface, isError, ZeroAddress, toQuantity,
  type EventLog, type Log, type Provider, type Signer
} from "ethers";
import { ProviderError } from "./errors";

const proposalAbi = [
  "function proposalCount() view returns (uint256)",
  "function getProposal(uint256) view returns (string title, string cid, bytes32 commitment, address proposer, uint8 status, uint256 totalBudget, uint256 withdrawn, uint256 voteId, uint256 phaseCount)",
  "function getPhase(uint256, uint256) view returns (string description, uint64 deadline, uint256 budget, uint8 status, uint256 withdrawn, address[] assignees)",
  "function createProposal(string title, string cid, bytes32 commitment, (string description, uint64 deadline, uint256 budget, address[] assignees)[] phaseInputs)",
  "function createPhaseContinuation(uint256 proposalId, uint256 phaseId)",
  "function withdrawPhaseBudget(uint256 proposalId, uint256 phaseId, uint256 amount)",
  "function treasuryBalance(address asset) view returns (uint256)",
  "function fundTreasury() payable",
  "event TreasuryFunded(address indexed from, address indexed asset, uint256 amount)",
  "event TreasuryWithdrawal(address indexed to, address indexed asset, uint256 amount)"
];
const votingAbi = [
  "function voteCount() view returns (uint256)",
  "function getSemaphoreGroupId(uint256) view returns (uint256)",
  "function getVote(uint256) view returns (uint8 voteClass, uint8 action, uint256 actionData, uint256 snapshotSize, uint64 initialDeadline, uint64 finalDeadline, uint8 status, bool passed, bool extended)",
  "function getCounts(uint256) view returns (uint64 participation, uint64 yesCount, uint64 noCount, uint64 abstainCount)",
  "function createVote(uint8 voteClass, uint8 action, uint256 actionData) returns (uint256)",
  "function getPhaseAction(uint256) view returns (uint256)",
  "function isEligible(uint256, address) view returns (bool)",
  "function castVote(uint256, uint8, (uint256 merkleTreeDepth, uint256 merkleTreeRoot, uint256 nullifier, uint256 message, uint256 scope, uint256[8] points))",
  "function extendVote(uint256)",
  "function finalizeVote(uint256)"
];
const semaphoreAbi = [
  "event MembersAdded(uint256 indexed groupId, uint256 startIndex, uint256[] identityCommitments, uint256 merkleTreeRoot)"
];
const yearAbi = [
  "function currentYear() view returns (uint256)",
  "function getYear(uint256) view returns (uint64 startsAt, uint64 endsAt, bool closed)",
  "function isActive(uint256) view returns (bool)"
];
const membershipAbi = [
  "function leave()",
  "function getMembership(address, uint256) view returns (uint8 status, uint64 joinedAt, uint64 leftAt, bytes32 usernameHandle)",
  "function activeMemberCount(uint256) view returns (uint256)",
  "function memberCount(uint256) view returns (uint256)",
  "function memberArrays(uint256, uint256) view returns (address)",
  "function kickCooldown(address, uint256) view returns (uint64)"
];
const identityAbi = [
  "function organisationName() view returns (string)",
  "function organisation() view returns (bytes32)",
  "function isIssuerActive(address) view returns (bool)"
];
const proposalInterface = new Interface(proposalAbi);
const proposalStatuses = ["pending", "active", "dropped", "invalidated"] as const;
const phaseStatuses = ["pending", "active", "completed", "invalidated"] as const;
const voteClasses = ["low-risk", "regular", "high-risk"] as const;
const voteActions = ["none", "proposal", "phase", "kick"] as const;
const voteStatuses = ["open", "finalized"] as const;
const batchSize = 16;
const readOptions = { blockTag: "pending" };

function isNativeTreasuryEvent(log: EventLog | Log): log is EventLog {
  return "args" in log && log.args.asset === ZeroAddress;
}

function isMembersAddedEvent(log: EventLog | Log): log is EventLog {
  return "args" in log && typeof log.args.startIndex === "bigint" &&
    Array.isArray(log.args.identityCommitments) &&
    log.args.identityCommitments.every((value: unknown) => typeof value === "bigint");
}

function revertReason(error: unknown, fallback = "The proposal transaction cannot run in its current state.") {
  if (isError(error, "CALL_EXCEPTION")) {
    return error.reason ?? fallback;
  }
  if (error instanceof Error) {
    const reason = /reverted with reason string '([^']*)'/.exec(error.message)?.[1];
    if (reason) return reason;
  }
  if (error && typeof error === "object" && "data" in error &&
    typeof error.data === "string" && error.data.startsWith("0x08c379a0")) {
    return String(proposalInterface.parseError(error.data)?.args[0]);
  }
}

export interface ProposalVote {
  id: string;
  voteClass: typeof voteClasses[number];
  action: typeof voteActions[number];
  actionData: string;
  phaseId: string;
  snapshotSize: number;
  initialDeadline: number;
  finalDeadline: number;
  status: typeof voteStatuses[number];
  passed: boolean;
  extended: boolean;
  participation: number;
  yes: number;
  no: number;
  abstain: number;
  voter?: { eligible: boolean };
}

export interface ProposalPhase {
  description: string;
  deadline: number;
  budget: string;
  status: typeof phaseStatuses[number];
  withdrawn: string;
  assignees: string[];
}

export interface Proposal {
  id: string;
  title: string;
  cid: string;
  commitment: string;
  proposer: string;
  status: typeof proposalStatuses[number];
  totalBudget: string;
  withdrawn: string;
  vote: ProposalVote;
  phases: ProposalPhase[];
}

export interface DaoState {
  organisation: string;
  year: { id: string; startsAt: number; endsAt: number; active: boolean; closed: boolean };
  activeMembers: number;
  treasuryBalance: string;
  issuer: { address: string; active: boolean };
  membership?: {
    status: number;
    joinedAt: number;
    leftAt: number;
    usernameHandle: string | null;
    kickCooldownUntil: number;
  };
  votes: ProposalVote[];
}

export interface DaoMember {
  wallet: string;
  usernameHandle: string | null;
  joinedAt: number;
  kickCooldownUntil: number;
}

export interface TreasuryTransaction {
  hash: string;
  index: number;
  direction: "funded" | "withdrawn";
  account: string;
  amount: string;
  timestamp: number;
}

function decodeUsernameHandle(value: string) {
  try {
    const handle = decodeBytes32String(value);
    return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}$/.test(handle) ? handle : null;
  } catch {
    return null;
  }
}

export class ProposalChain {
  private readonly proposals: Contract;
  private readonly voting: Contract;
  private readonly years: Contract;
  private readonly membership: Contract;
  private readonly identity: Contract;
  private voteSweep?: Promise<void>;

  constructor(
    private readonly provider: Provider,
    addresses: {
      ProposalTreasury: string;
      Voting: string;
      AcademicYearRegistry: string;
      Membership: string;
      IdentityRegistry: string;
      IdentityIssuer: string;
      Semaphore: string;
    },
    private readonly chainId: bigint,
    private readonly relayer: Signer,
    private readonly deploymentBlock = 0
  ) {
    this.proposals = new Contract(addresses.ProposalTreasury, proposalInterface, provider);
    this.voting = new Contract(addresses.Voting, votingAbi, provider);
    this.years = new Contract(addresses.AcademicYearRegistry, yearAbi, provider);
    this.membership = new Contract(addresses.Membership, membershipAbi, provider);
    this.identity = new Contract(addresses.IdentityRegistry, identityAbi, provider);
    this.semaphore = new Contract(addresses.Semaphore, semaphoreAbi, provider);
    this.issuerAddress = addresses.IdentityIssuer;
  }

  private readonly issuerAddress: string;
  private readonly semaphore: Contract;

  async list(wallet?: string): Promise<Proposal[]> {
    const count: bigint = await this.proposals.proposalCount(readOptions);
    const proposals: Proposal[] = [];
    for (let newest = count; newest > 0n; newest -= BigInt(batchSize)) {
      const remaining = newest < BigInt(batchSize) ? Number(newest) : batchSize;
      const batch = await Promise.all(Array.from(
        { length: remaining },
        (_, index) => this.get(newest - BigInt(index), wallet)
      ));
      proposals.push(...batch);
    }
    return proposals;
  }

  async get(id: bigint, wallet?: string): Promise<Proposal> {
    const count: bigint = await this.proposals.proposalCount(readOptions);
    if (id === 0n || id > count) throw new ProviderError(404, "Proposal not found.");
    const record = await this.proposals.getProposal(id, readOptions);
    const vote = await this.readVote(BigInt(record.voteId), undefined, wallet);
    const phases = await Promise.all(Array.from(
      { length: Number(record.phaseCount) },
      async (_, index): Promise<ProposalPhase> => {
        const phase = await this.proposals.getPhase(id, index, readOptions);
        return {
          description: phase.description,
          deadline: Number(phase.deadline),
          budget: formatEther(phase.budget),
          status: phaseStatuses[Number(phase.status)],
          withdrawn: formatEther(phase.withdrawn),
          assignees: Array.from(phase.assignees)
        };
      }
    ));
    return {
      id: id.toString(),
      title: record.title,
      cid: record.cid,
      commitment: record.commitment,
      proposer: record.proposer,
      status: proposalStatuses[Number(record.status)],
      totalBudget: formatEther(record.totalBudget),
      withdrawn: formatEther(record.withdrawn),
      vote,
      phases
    };
  }

  async currentState(wallet?: string): Promise<DaoState> {
    const yearId: bigint = await this.years.currentYear(readOptions);
    const [year, active, activeMembers, balance, organisation, issuerActive] = await Promise.all([
      this.years.getYear(yearId, readOptions),
      this.years.isActive(yearId, readOptions),
      this.membership.activeMemberCount(yearId, readOptions),
      this.proposals.treasuryBalance("0x0000000000000000000000000000000000000000", readOptions),
      this.identity.organisationName(readOptions),
      this.identity.isIssuerActive(this.issuerAddress, readOptions)
    ]);
    const state: DaoState = {
      organisation,
      year: {
        id: yearId.toString(),
        startsAt: Number(year.startsAt),
        endsAt: Number(year.endsAt),
        active,
        closed: year.closed
      },
      activeMembers: Number(activeMembers),
      treasuryBalance: formatEther(balance),
      issuer: { address: this.issuerAddress, active: issuerActive },
      votes: await this.listVotes(wallet)
    };
    if (wallet) {
      const [record, kickCooldownUntil] = await Promise.all([
        this.membership.getMembership(wallet, yearId, readOptions),
        this.membership.kickCooldown(wallet, yearId, readOptions)
      ]);
      state.membership = {
        status: Number(record.status),
        joinedAt: Number(record.joinedAt),
        leftAt: Number(record.leftAt),
        usernameHandle: decodeUsernameHandle(record.usernameHandle),
        kickCooldownUntil: Number(kickCooldownUntil)
      };
    }
    return state;
  }

  async members(): Promise<DaoMember[]> {
    const yearId: bigint = await this.years.currentYear(readOptions);
    const count: bigint = await this.membership.memberCount(yearId, readOptions);
    const members: DaoMember[] = [];
    for (let start = 0n; start < count; start += BigInt(batchSize)) {
      const size = Number(count - start < BigInt(batchSize) ? count - start : BigInt(batchSize));
      const wallets: string[] = await Promise.all(Array.from(
        { length: size },
        (_, index) => this.membership.memberArrays(yearId, start + BigInt(index), readOptions)
      ));
      const records = await Promise.all(wallets.map(async wallet => {
        const [record, kickCooldownUntil] = await Promise.all([
          this.membership.getMembership(wallet, yearId, readOptions),
          this.membership.kickCooldown(wallet, yearId, readOptions)
        ]);
        return { wallet, record, kickCooldownUntil };
      }));
      members.push(...records.flatMap(({ wallet, record, kickCooldownUntil }) => Number(record.status) === 1 ? [{
        wallet,
        usernameHandle: decodeUsernameHandle(record.usernameHandle),
        joinedAt: Number(record.joinedAt),
        kickCooldownUntil: Number(kickCooldownUntil)
      }] : []));
    }
    return members;
  }

  async transactions(): Promise<TreasuryTransaction[]> {
    const funded: EventLog[] = [];
    const withdrawn: EventLog[] = [];
    let toBlock = await this.provider.getBlockNumber();
    while (toBlock >= this.deploymentBlock && funded.length + withdrawn.length < 10) {
      const fromBlock = Math.max(this.deploymentBlock, toBlock - 4999);
      const [fundedChunk, withdrawnChunk] = await Promise.all([
        this.proposals.queryFilter(this.proposals.filters.TreasuryFunded(), fromBlock, toBlock),
        this.proposals.queryFilter(this.proposals.filters.TreasuryWithdrawal(), fromBlock, toBlock)
      ]);
      funded.push(...fundedChunk.filter(isNativeTreasuryEvent));
      withdrawn.push(...withdrawnChunk.filter(isNativeTreasuryEvent));
      toBlock = fromBlock - 1;
    }
    const entries = [
      ...funded.map(log => ({
        hash: log.transactionHash,
        index: log.index,
        direction: "funded" as const,
        account: log.args.from,
        amount: formatEther(log.args.amount),
        blockNumber: log.blockNumber
      })),
      ...withdrawn.map(log => ({
        hash: log.transactionHash,
        index: log.index,
        direction: "withdrawn" as const,
        account: log.args.to,
        amount: formatEther(log.args.amount),
        blockNumber: log.blockNumber
      }))
    ].sort((left, right) => right.blockNumber - left.blockNumber || right.index - left.index).slice(0, 10);
    const blocks = new Map<number, Promise<number>>();
    for (const entry of entries) {
      if (!blocks.has(entry.blockNumber)) {
        blocks.set(entry.blockNumber, this.provider.getBlock(entry.blockNumber).then(block => {
          if (!block) throw new ProviderError(503, "A treasury transaction block is unavailable.");
          return block.timestamp;
        }));
      }
    }
    return Promise.all(entries.map(async ({ blockNumber, ...entry }) => ({
      ...entry,
      timestamp: await blocks.get(blockNumber)!
    })));
  }

  async fundTransaction(from: string, amount: bigint) {
    const to = await this.proposals.getAddress();
    const transaction = {
      from,
      to,
      data: this.proposals.interface.encodeFunctionData("fundTreasury"),
      value: toQuantity(amount)
    };
    try {
      await this.provider.call({ ...transaction, ...readOptions });
    } catch (error) {
      const reason = revertReason(error);
      if (reason) throw new ProviderError(409, reason);
      throw error;
    }
    return { transaction, chainId: toQuantity(this.chainId) };
  }

  async listVotes(wallet?: string): Promise<ProposalVote[]> {
    const count: bigint = await this.voting.voteCount(readOptions);
    const votes: ProposalVote[] = [];
    for (let newest = count; newest > 0n; newest -= BigInt(batchSize)) {
      const remaining = newest < BigInt(batchSize) ? Number(newest) : batchSize;
      votes.push(...await Promise.all(Array.from(
        { length: remaining },
        (_, index) => this.readVote(newest - BigInt(index), undefined, wallet)
      )));
    }
    return votes;
  }

  async voteProofData(voteId: bigint) {
    const count: bigint = await this.voting.voteCount(readOptions);
    if (voteId === 0n || voteId > count) throw new ProviderError(404, "Vote not found.");
    const [vote, block] = await Promise.all([
      this.voting.getVote(voteId, readOptions),
      this.provider.getBlock("latest")
    ]);
    if (Number(vote.status) !== 0 || !block || Number(vote.finalDeadline) <= block.timestamp) {
      throw new ProviderError(409, "This vote is closed or has expired.");
    }

    const groupId: bigint = await this.voting.getSemaphoreGroupId(voteId, readOptions);
    const filter = this.semaphore.filters.MembersAdded(groupId);
    const latestBlock = await this.provider.getBlockNumber();
    const events = [];
    for (let fromBlock = this.deploymentBlock; fromBlock <= latestBlock; fromBlock += 5000) {
      const toBlock = Math.min(fromBlock + 4999, latestBlock);
      events.push(...await this.semaphore.queryFilter(filter, fromBlock, toBlock));
      if (events.length > 1) break;
    }
    if (events.length !== 1 || !isMembersAddedEvent(events[0]) || events[0].args.startIndex !== 0n) {
      throw new ProviderError(503, "The vote's Semaphore membership snapshot is unavailable.");
    }
    const commitments = Array.from(events[0].args.identityCommitments, (value: bigint) => value.toString());
    if (commitments.length !== Number(vote.snapshotSize)) {
      throw new ProviderError(503, "The vote's Semaphore membership snapshot is incomplete.");
    }
    return { commitments, chainId: toQuantity(this.chainId) };
  }

  async relayVote(
    voteId: bigint,
    choice: number,
    proof: {
      merkleTreeDepth: number;
      merkleTreeRoot: bigint;
      nullifier: bigint;
      message: bigint;
      scope: bigint;
      points: bigint[];
    }
  ) {
    const to = await this.voting.getAddress();
    const data = this.voting.interface.encodeFunctionData("castVote", [voteId, choice, proof]);
    const from = await this.relayer.getAddress();
    try {
      await this.provider.call({ from, to, data, ...readOptions });
      const transaction = await this.relayer.sendTransaction({ to, data });
      return { hash: transaction.hash, chainId: toQuantity(this.chainId) };
    } catch (error) {
      const reason = revertReason(error, "The vote may have expired, already been cast, or the proof is invalid.");
      if (reason) throw new ProviderError(409, reason);
      throw error;
    }
  }

  async relayFinalizeVote(voteId: bigint) {
    const count: bigint = await this.voting.voteCount(readOptions);
    if (voteId === 0n || voteId > count) throw new ProviderError(404, "Vote not found.");
    const [vote, counts] = await Promise.all([
      this.voting.getVote(voteId, readOptions),
      this.voting.getCounts(voteId, readOptions)
    ]);
    if (Number(vote.status) !== 0) throw new ProviderError(409, "This vote is already finalized.");
    const block = await this.provider.getBlock("latest");
    if (counts.participation !== vote.snapshotSize && (!block || block.timestamp < Number(vote.finalDeadline))) {
      throw new ProviderError(409, "This vote cannot be finalized before its deadline unless all eligible members have voted.");
    }

    const to = await this.voting.getAddress();
    const data = this.voting.interface.encodeFunctionData("finalizeVote", [voteId]);
    const from = await this.relayer.getAddress();
    try {
      await this.provider.call({ from, to, data, ...readOptions });
      const transaction = await this.relayer.sendTransaction({ to, data });
      const receipt = await transaction.wait();
      if (!receipt || receipt.status !== 1) throw new ProviderError(409, "Vote finalization failed on-chain.");
      return { hash: transaction.hash, chainId: toQuantity(this.chainId) };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const reason = revertReason(error, "The vote cannot be finalized in its current state.");
      if (reason) throw new ProviderError(409, reason);
      throw error;
    }
  }

  async sweepDueVotes() {
    if (this.voteSweep) return this.voteSweep;
    this.voteSweep = this.scanDueVotes();
    try {
      await this.voteSweep;
    } finally {
      this.voteSweep = undefined;
    }
  }

  startVoteKeeper(intervalMs = 15_000) {
    const run = () => void this.sweepDueVotes().catch(error => {
      console.error("Vote keeper sweep failed:", error);
    });
    run();
    const timer = setInterval(run, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  private async scanDueVotes() {
    const [voteCount, block] = await Promise.all([
      this.voting.voteCount(readOptions) as Promise<bigint>,
      this.provider.getBlock("latest")
    ]);
    if (!block) return;

    for (let voteId = 1n; voteId <= voteCount; voteId++) {
      try {
        const [vote, counts] = await Promise.all([
          this.voting.getVote(voteId, readOptions),
          this.voting.getCounts(voteId, readOptions)
        ]);
        if (Number(vote.status) !== 0) continue;

        const quorumRequired = [10n, 30n, 50n][Number(vote.voteClass)];
        const quorumMet = counts.participation * 100n >= vote.snapshotSize * quorumRequired;
        if (block.timestamp >= Number(vote.initialDeadline) && !vote.extended && !quorumMet) {
          await this.relayExtendVote(voteId);
        } else if (block.timestamp >= Number(vote.finalDeadline)) {
          await this.relayFinalizeVote(voteId);
        }
      } catch (error) {
        console.error(`Vote keeper could not process vote ${voteId}:`, error);
      }
    }
  }

  async relayExtendVote(voteId: bigint) {
    const count: bigint = await this.voting.voteCount(readOptions);
    if (voteId === 0n || voteId > count) throw new ProviderError(404, "Vote not found.");
    const [vote, counts, block] = await Promise.all([
      this.voting.getVote(voteId, readOptions),
      this.voting.getCounts(voteId, readOptions),
      this.provider.getBlock("latest")
    ]);
    if (Number(vote.status) !== 0) throw new ProviderError(409, "This vote is already finalized.");
    if (vote.extended) throw new ProviderError(409, "This vote has already been extended.");
    if (!block || block.timestamp < Number(vote.initialDeadline)) {
      throw new ProviderError(409, "This vote cannot be extended before its initial deadline.");
    }
    const quorum = [10, 30, 50][Number(vote.voteClass)];
    if (counts.participation * 100n >= vote.snapshotSize * BigInt(quorum)) {
      throw new ProviderError(409, "This vote has met quorum and cannot be extended.");
    }

    const to = await this.voting.getAddress();
    const data = this.voting.interface.encodeFunctionData("extendVote", [voteId]);
    const from = await this.relayer.getAddress();
    try {
      await this.provider.call({ from, to, data, ...readOptions });
      const transaction = await this.relayer.sendTransaction({ to, data });
      const receipt = await transaction.wait();
      if (!receipt || receipt.status !== 1) throw new ProviderError(409, "Vote extension failed on-chain.");
      return { hash: transaction.hash, chainId: toQuantity(this.chainId) };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const reason = revertReason(error, "The vote cannot be extended in its current state.");
      if (reason) throw new ProviderError(409, reason);
      throw error;
    }
  }

  private async readVote(voteId?: bigint, proposalId?: bigint, wallet?: string): Promise<ProposalVote> {
    if (proposalId !== undefined) {
      const proposal = await this.proposals.getProposal(proposalId, readOptions);
      voteId = BigInt(proposal.voteId);
    }
    if (voteId === undefined || voteId === 0n) throw new ProviderError(404, "Vote not found.");
    const [vote, counts, phaseId] = await Promise.all([
      this.voting.getVote(voteId, readOptions),
      this.voting.getCounts(voteId, readOptions),
      this.voting.getPhaseAction(voteId, readOptions)
    ]);
    const result: ProposalVote = {
      id: voteId.toString(),
      voteClass: voteClasses[Number(vote.voteClass)],
      action: voteActions[Number(vote.action)],
      actionData: vote.actionData.toString(),
      phaseId: phaseId.toString(),
      snapshotSize: Number(vote.snapshotSize),
      initialDeadline: Number(vote.initialDeadline),
      finalDeadline: Number(vote.finalDeadline),
      status: voteStatuses[Number(vote.status)],
      passed: vote.passed,
      extended: vote.extended,
      participation: Number(counts.participation),
      yes: Number(counts.yesCount),
      no: Number(counts.noCount),
      abstain: Number(counts.abstainCount)
    };
    if (wallet) {
      result.voter = { eligible: await this.voting.isEligible(voteId, wallet, readOptions) };
    }
    return result;
  }

  async transaction(from: string, title: string, cid: string, commitment: string, phases: readonly unknown[]) {
    const to = await this.proposals.getAddress();
    const data = this.proposals.interface.encodeFunctionData("createProposal", [
      title,
      cid,
      commitment,
      phases
    ]);
    return this.prepareTransaction(from, to, data);
  }

  async leaveTransaction(from: string) {
    const to = await this.membership.getAddress();
    const data = this.membership.interface.encodeFunctionData("leave");
    return this.prepareTransaction(from, to, data);
  }

  async kickTransaction(from: string, target: string) {
    const yearId: bigint = await this.years.currentYear(readOptions);
    const targetRecord = await this.membership.getMembership(target, yearId, readOptions);
    if (Number(targetRecord.status) !== 1) throw new ProviderError(409, "The selected wallet is not an active member.");
    const voteCount: bigint = await this.voting.voteCount(readOptions);
    for (let voteId = 1n; voteId <= voteCount; voteId++) {
      const vote = await this.voting.getVote(voteId, readOptions);
      if (Number(vote.action) === 3 && Number(vote.status) === 0 && vote.actionData === BigInt(target)) {
        throw new ProviderError(409, "An open removal vote already exists for this member.");
      }
    }
    const to = await this.voting.getAddress();
    const data = this.voting.interface.encodeFunctionData("createVote", [2, 3, BigInt(target)]);
    return this.prepareTransaction(from, to, data);
  }

  async phaseContinuationTransaction(from: string, proposalId: bigint, phaseId: number) {
    const to = await this.proposals.getAddress();
    const data = this.proposals.interface.encodeFunctionData("createPhaseContinuation", [proposalId, phaseId]);
    return this.prepareTransaction(from, to, data);
  }

  async phaseWithdrawalTransaction(from: string, proposalId: bigint, phaseId: number, amount: bigint) {
    const to = await this.proposals.getAddress();
    const data = this.proposals.interface.encodeFunctionData("withdrawPhaseBudget", [proposalId, phaseId, amount]);
    return this.prepareTransaction(from, to, data);
  }

  private async prepareTransaction(from: string, to: string, data: string) {
    const transaction = { from, to, data };
    try {
      await this.provider.call({ ...transaction, ...readOptions });
    } catch (error) {
      const reason = revertReason(error);
      if (reason) throw new ProviderError(409, reason);
      throw error;
    }
    return { transaction, chainId: toQuantity(this.chainId) };
  }
}
