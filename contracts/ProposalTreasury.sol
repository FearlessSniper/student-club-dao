// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AcademicYearRegistry} from "./AcademicYearRegistry.sol";
import {Membership} from "./Membership.sol";
import {Voting} from "./Voting.sol";

contract ProposalTreasury is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum ProposalStatus { Pending, Active, Dropped, Invalidated }
    enum PhaseStatus { Pending, Active, Completed, Invalidated }

    struct PhaseInput {
        string description;
        uint64 deadline;
        uint256 budget;
        address[] assignees;
    }

    struct Proposal {
        string title;
        string cid;
        bytes32 commitment;
        address proposer;
        ProposalStatus status;
        uint256 totalBudget;
        uint256 withdrawn;
        uint256 voteId;
        uint256 phaseCount;
    }

    struct Phase {
        string description;
        uint64 deadline;
        uint256 budget;
        address[] assignees;
        PhaseStatus status;
        uint256 withdrawn;
    }

    AcademicYearRegistry public immutable yearRegistry;
    Membership public immutable membership;
    Voting public immutable voting;

    uint256 private nextProposalId = 1;
    mapping(uint256 => Proposal) private proposals;
    mapping(uint256 => mapping(uint256 => Phase)) private phases;
    mapping(address => bool) public configuredToken;

    event ProposalCreated(uint256 indexed proposalId, string cid, bytes32 commitment, address indexed proposer, uint256 voteId);
    event PhaseStatusChanged(uint256 indexed proposalId, uint256 indexed phaseId, PhaseStatus status);
    event TreasuryFunded(address indexed from, address indexed asset, uint256 amount);
    event TreasuryWithdrawal(address indexed to, address indexed asset, uint256 amount);
    event ProposalInvalidated(uint256 indexed proposalId);

    constructor(address owner, AcademicYearRegistry yearRegistry_, Membership membership_, Voting voting_)
        Ownable(owner)
    {
        yearRegistry = yearRegistry_;
        membership = membership_;
        voting = voting_;
    }

    receive() external payable {
        revert("Use fundTreasury");
    }

    function configureToken(address token, bool enabled) external onlyOwner {
        require(token != address(0), "Invalid token");
        configuredToken[token] = enabled;
    }

    function createProposal(
        string calldata title,
        string calldata cid,
        bytes32 commitment,
        PhaseInput[] calldata phaseInputs
    ) external returns (uint256 proposalId) {
        require(membership.isMember(msg.sender, yearRegistry.currentYear()), "Not member");
        require(bytes(title).length != 0 && bytes(title).length <= 128, "Invalid title");
        require(bytes(cid).length != 0, "CID required");
        require(phaseInputs.length != 0, "Invalid budget");

        uint256 sum;
        uint64 previousDeadline;
        for (uint256 i = 0; i < phaseInputs.length; ++i) {
            PhaseInput calldata input = phaseInputs[i];
            require(input.deadline > block.timestamp, "Invalid deadline");
            require(i == 0 || input.deadline > previousDeadline, "Unordered deadlines");
            require(input.budget != 0 && input.assignees.length != 0, "Invalid phase");
            sum += input.budget;
            previousDeadline = input.deadline;
        }
        proposalId = nextProposalId++;
        Proposal storage proposal = proposals[proposalId];
        proposal.title = title;
        proposal.cid = cid;
        proposal.commitment = commitment;
        proposal.proposer = msg.sender;
        proposal.status = ProposalStatus.Pending;
        proposal.totalBudget = sum;
        proposal.phaseCount = phaseInputs.length;

        for (uint256 i = 0; i < phaseInputs.length; ++i) {
            PhaseInput calldata input = phaseInputs[i];
            Phase storage phase = phases[proposalId][i];
            phase.description = input.description;
            phase.deadline = input.deadline;
            phase.budget = input.budget;
            phase.status = PhaseStatus.Pending;
            for (uint256 j = 0; j < input.assignees.length; ++j) {
                require(input.assignees[j] != address(0), "Invalid assignee");
                phase.assignees.push(input.assignees[j]);
            }
        }

        uint256 voteId = voting.createVote(
            Voting.VoteClass.Regular,
            Voting.Action.Proposal,
            proposalId
        );
        proposal.voteId = voteId;
        emit ProposalCreated(proposalId, cid, commitment, msg.sender, voteId);
    }

    function proposalCount() external view returns (uint256) {
        return nextProposalId - 1;
    }

    function getProposal(uint256 proposalId) external view returns (
        string memory title,
        string memory cid,
        bytes32 commitment,
        address proposer,
        ProposalStatus status,
        uint256 totalBudget,
        uint256 withdrawn,
        uint256 voteId,
        uint256 phaseCount
    ) {
        Proposal storage proposal = proposals[proposalId];
        return (
            proposal.title,
            proposal.cid,
            proposal.commitment,
            proposal.proposer,
            proposal.status,
            proposal.totalBudget,
            proposal.withdrawn,
            proposal.voteId,
            proposal.phaseCount
        );
    }

    function getPhase(uint256 proposalId, uint256 phaseId) external view returns (
        string memory description,
        uint64 deadline,
        uint256 budget,
        PhaseStatus status,
        uint256 withdrawn,
        address[] memory assignees
    ) {
        Phase storage phase = phases[proposalId][phaseId];
        return (phase.description, phase.deadline, phase.budget, phase.status, phase.withdrawn, phase.assignees);
    }

    function approveProposal(uint256 proposalId, uint256 voteId) external {
        require(msg.sender == address(voting), "Only voting");
        Proposal storage proposal = proposals[proposalId];
        require(proposal.status == ProposalStatus.Pending, "Not pending");
        require(proposal.voteId == voteId, "Wrong vote");
        (Voting.Status status, bool passed) = voting.getResult(voteId);
        require(status == Voting.Status.Finalized, "Not finalized");
        if (passed) {
            proposal.status = ProposalStatus.Active;
            phases[proposalId][0].status = PhaseStatus.Active;
            emit PhaseStatusChanged(proposalId, 0, PhaseStatus.Active);
        } else {
            proposal.status = ProposalStatus.Dropped;
        }
    }

    function createPhaseContinuation(uint256 proposalId, uint256 phaseId) external returns (uint256 voteId) {
        Proposal storage proposal = proposals[proposalId];
        require(proposal.status == ProposalStatus.Active, "Proposal inactive");
        require(membership.isMember(msg.sender, yearRegistry.currentYear()), "Not member");
        require(phaseId + 1 < proposal.phaseCount, "No next phase");
        Phase storage phase = phases[proposalId][phaseId];
        require(block.timestamp >= phase.deadline, "Phase not expired");
        require(phase.status == PhaseStatus.Active, "Phase not active");
        phase.status = PhaseStatus.Completed;
        emit PhaseStatusChanged(proposalId, phaseId, PhaseStatus.Completed);

        voteId = voting.createVote(Voting.VoteClass.LowRisk, Voting.Action.Phase, proposalId);
        voting.setPhaseAction(voteId, phaseId + 1);
    }

    function approvePhase(uint256 proposalId, uint256 phaseId, uint256 _voteId) external {
        require(msg.sender == address(voting), "Only voting");
        Proposal storage proposal = proposals[proposalId];
        require(proposal.status == ProposalStatus.Active, "Proposal inactive");
        Phase storage nextPhase = phases[proposalId][phaseId];
        require(nextPhase.status == PhaseStatus.Pending, "Not pending");
        nextPhase.status = PhaseStatus.Active;
        phases[proposalId][phaseId - 1].status = PhaseStatus.Completed;
        emit PhaseStatusChanged(proposalId, phaseId, PhaseStatus.Active);
    }

    function invalidateAfterFailedPhase(uint256 proposalId, uint256 phaseId, uint256 _voteId) external {
        require(msg.sender == address(voting), "Only voting");
        Proposal storage proposal = proposals[proposalId];
        proposal.status = ProposalStatus.Invalidated;
        emit ProposalInvalidated(proposalId);
        for (uint256 i = phaseId; i < proposal.phaseCount; ++i) {
            Phase storage phase = phases[proposalId][i];
            if (phase.status != PhaseStatus.Completed) {
                phase.status = PhaseStatus.Invalidated;
                emit PhaseStatusChanged(proposalId, i, PhaseStatus.Invalidated);
            }
        }
    }

    function withdrawPhaseBudget(uint256 proposalId, uint256 phaseId, uint256 amount)
        external
        nonReentrant
    {
        Proposal storage proposal = proposals[proposalId];
        require(proposal.status == ProposalStatus.Active, "Proposal inactive");
        Phase storage phase = phases[proposalId][phaseId];
        require(phase.status == PhaseStatus.Active, "Phase inactive");
        require(block.timestamp <= phase.deadline, "Deadline passed");

        bool assigned;
        for (uint256 i = 0; i < phase.assignees.length; ++i) {
            if (phase.assignees[i] == msg.sender) assigned = true;
        }
        require(assigned, "Not assignee");
        require(amount != 0 && phase.withdrawn + amount <= phase.budget, "Budget exceeded");

        phase.withdrawn += amount;
        proposal.withdrawn += amount;
        (bool sent,) = msg.sender.call{value: amount}("");
        require(sent, "Transfer failed");
        emit TreasuryWithdrawal(msg.sender, address(0), amount);
    }

    function fundTreasury() external payable {
        emit TreasuryFunded(msg.sender, address(0), msg.value);
    }

    function fundTokenTreasury(address token, uint256 amount) external {
        require(configuredToken[token], "Token not configured");
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        emit TreasuryFunded(msg.sender, token, amount);
    }

    function treasuryBalance(address asset) external view returns (uint256) {
        if (asset == address(0)) return address(this).balance;
        require(configuredToken[asset], "Token not configured");
        return IERC20(asset).balanceOf(address(this));
    }
}
