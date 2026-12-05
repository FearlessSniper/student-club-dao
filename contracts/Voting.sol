// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";
import "@semaphore-protocol/contracts/Semaphore.sol";
import "@semaphore-protocol/contracts/base/SemaphoreGroups.sol";
import "@semaphore-protocol/contracts/base/SemaphoreVerifier.sol";
import {AcademicYearRegistry} from "./AcademicYearRegistry.sol";
import {Membership} from "./Membership.sol";

interface IActionHandler {
    function approveProposal(uint256 proposalId, uint256 voteId) external;
    function approvePhase(uint256 proposalId, uint256 phaseId, uint256 voteId) external;
    function invalidateAfterFailedPhase(uint256 proposalId, uint256 phaseId, uint256 voteId) external;
}

contract Voting is Ownable {
    enum VoteClass { LowRisk, Regular, HighRisk }
    enum Action { None, Proposal, Phase, Kick }
    enum Status { Open, Finalized }

    struct Vote {
        VoteClass voteClass;
        Action action;
        uint256 actionData;
        uint256 phaseId;
        uint256 yearId;
        uint256 snapshotSize;
        uint64 initialDeadline;
        uint64 finalDeadline;
        bool extended;
        Status status;
        bool passed;
        uint64 participation;
        uint64 yesCount;
        uint64 noCount;
        uint64 abstainCount;
        uint256 semaphoreGroupId;
    }

    AcademicYearRegistry public immutable yearRegistry;
    Membership public immutable membership;
    ISemaphore public immutable semaphore;
    address public proposalContract;
    address public voteRelayer;

    uint256 private nextVoteId = 1;
    mapping(uint256 => Vote) private votes;
    mapping(uint256 => address[]) private snapshotWallets;

    event VoteCreated(uint256 indexed voteId, VoteClass voteClass, Action action, uint256 actionData);
    event VoteCast(uint256 indexed voteId, uint8 choice);
    event VoteRelayerUpdated(address indexed previousRelayer, address indexed newRelayer);
    event VoteExtended(uint256 indexed voteId, uint64 deadline);
    event VoteFinalized(uint256 indexed voteId, bool passed);

    constructor(address owner, AcademicYearRegistry yearRegistry_, Membership membership_, ISemaphore semaphore_)
        Ownable(owner)
    {
        yearRegistry = yearRegistry_;
        membership = membership_;
        semaphore = semaphore_;
    }

    function setProposalContract(address proposalContract_) external onlyOwner {
        proposalContract = proposalContract_;
    }

    function setVoteRelayer(address voteRelayer_) external onlyOwner {
        require(voteRelayer_ != address(0), "Invalid relayer");
        emit VoteRelayerUpdated(voteRelayer, voteRelayer_);
        voteRelayer = voteRelayer_;
    }

    function createVote(VoteClass voteClass, Action action, uint256 actionData)
        external
        returns (uint256)
    {
        require(
            membership.isMember(msg.sender, yearRegistry.currentYear())
                || (action == Action.Proposal && msg.sender == proposalContract)
                || (action == Action.Phase && msg.sender == proposalContract),
            "Not permitted"
        );
        if (action == Action.Kick) {
            address target = address(uint160(actionData));
            uint64 cooldown = membership.kickCooldown(target, yearRegistry.currentYear());
            require(cooldown == 0 || block.timestamp >= cooldown, "Kick cooldown");
        }

        uint256 yearId = yearRegistry.currentYear();
        address[] memory wallets = membership.snapshotMembers(yearId);
        uint256[] memory commitments = membership.snapshotCommitments(yearId);
        require(wallets.length > 0, "Empty snapshot");

        uint256 voteId = nextVoteId++;
        Vote storage vote = votes[voteId];
        vote.voteClass = voteClass;
        vote.action = action;
        vote.actionData = actionData;
        vote.yearId = yearId;
        vote.snapshotSize = wallets.length;
        vote.initialDeadline = uint64(block.timestamp + (voteClass == VoteClass.HighRisk ? 7 days : 3 days));
        vote.finalDeadline = vote.initialDeadline;
        vote.semaphoreGroupId = semaphore.createGroup(address(this), 7 days);
        if (commitments.length != 0) semaphore.addMembers(vote.semaphoreGroupId, commitments);

        for (uint256 i = 0; i < wallets.length; ++i) {
            snapshotWallets[voteId].push(wallets[i]);
        }
        emit VoteCreated(voteId, voteClass, action, actionData);
        return voteId;
    }

    function getVote(uint256 voteId) external view returns (
        VoteClass voteClass,
        Action action,
        uint256 actionData,
        uint256 snapshotSize,
        uint64 initialDeadline,
        uint64 finalDeadline,
        Status status,
        bool passed,
        bool extended
    ) {
        Vote storage vote = votes[voteId];
        return (
            vote.voteClass,
            vote.action,
            vote.actionData,
            vote.snapshotSize,
            vote.initialDeadline,
            vote.finalDeadline,
            vote.status,
            vote.passed,
            vote.extended
        );
    }

    function voteCount() external view returns (uint256) {
        return nextVoteId - 1;
    }

    function getSemaphoreGroupId(uint256 voteId) external view returns (uint256) {
        return votes[voteId].semaphoreGroupId;
    }

    function isEligible(uint256 voteId, address wallet) public view returns (bool) {
        for (uint256 i = 0; i < snapshotWallets[voteId].length; ++i) {
            if (snapshotWallets[voteId][i] == wallet) return true;
        }
        return false;
    }

    function castVote(uint256 voteId, uint8 choice, ISemaphore.SemaphoreProof calldata proof) external {
        Vote storage vote = votes[voteId];
        require(msg.sender == voteRelayer, "Only relayer");
        require(vote.status == Status.Open, "Finalized");
        require(choice >= 1 && choice <= 3, "Invalid choice");
        require(block.timestamp < vote.finalDeadline, "Expired");
        require(proof.scope == voteId, "Wrong scope");
        require(proof.message == choice, "Wrong message");

        semaphore.validateProof(vote.semaphoreGroupId, proof);

        vote.participation++;
        if (choice == 1) vote.yesCount++;
        else if (choice == 2) vote.noCount++;
        else vote.abstainCount++;
        emit VoteCast(voteId, choice);
        if (vote.participation == vote.snapshotSize) _finalizeVote(voteId, vote);
    }

    function extendVote(uint256 voteId) external {
        Vote storage vote = votes[voteId];
        require(vote.status == Status.Open, "Finalized");
        require(block.timestamp >= vote.initialDeadline, "Not expired");
        require(!vote.extended, "Already extended");
        require(vote.finalDeadline == vote.initialDeadline, "Invalid state");
        if (quorumMet(voteId)) revert("Quorum met");

        vote.extended = true;
        vote.finalDeadline = uint64(block.timestamp + 2 days);
        emit VoteExtended(voteId, vote.finalDeadline);
    }

    function quorumMet(uint256 voteId) public view returns (bool) {
        Vote storage vote = votes[voteId];
        uint256 required = vote.voteClass == VoteClass.LowRisk ? 10
            : vote.voteClass == VoteClass.Regular ? 30 : 50;
        return vote.participation * 100 >= vote.snapshotSize * required;
    }

    function finalizeVote(uint256 voteId) external {
        Vote storage vote = votes[voteId];
        require(vote.status == Status.Open, "Finalized");
        require(block.timestamp >= vote.finalDeadline || vote.participation == vote.snapshotSize, "Not expired");

        _finalizeVote(voteId, vote);
    }

    function _finalizeVote(uint256 voteId, Vote storage vote) internal {
        bool passed = false;
        if (quorumMet(voteId)) {
            uint64 yesAndNo = vote.yesCount + vote.noCount;
            if (yesAndNo != 0) {
                if (vote.voteClass == VoteClass.HighRisk) {
                    passed = uint256(vote.yesCount) * 3 >= uint256(yesAndNo) * 2;
                } else {
                    uint256 required = vote.voteClass == VoteClass.LowRisk ? 30 : 50;
                    passed = uint256(vote.yesCount) * 100 >= uint256(yesAndNo) * required;
                }
            }
        }

        vote.status = Status.Finalized;
        vote.passed = passed;
        emit VoteFinalized(voteId, passed);

        if (vote.action == Action.Kick) {
            address target = address(uint160(vote.actionData));
            if (passed) membership.removeMember(target, voteId, vote.yearId);
            else membership.recordFailedKick(target, vote.yearId);
        } else if (vote.action == Action.Proposal) {
            IActionHandler(proposalContract).approveProposal(vote.actionData, voteId);
        } else if (vote.action == Action.Phase) {
            if (passed) IActionHandler(proposalContract).approvePhase(vote.actionData, vote.phaseId, voteId);
            else IActionHandler(proposalContract).invalidateAfterFailedPhase(vote.actionData, vote.phaseId, voteId);
        }
    }

    function setPhaseAction(uint256 voteId, uint256 phaseId) external {
        require(msg.sender == proposalContract, "Only proposals");
        votes[voteId].phaseId = phaseId;
    }

    function getCounts(uint256 voteId) external view returns (uint64 participation, uint64 yesCount, uint64 noCount, uint64 abstainCount) {
        Vote storage vote = votes[voteId];
        return (vote.participation, vote.yesCount, vote.noCount, vote.abstainCount);
    }

    function getPhaseAction(uint256 voteId) external view returns (uint256) {
        return votes[voteId].phaseId;
    }

    function isPassed(uint256 voteId) external view returns (bool) {
        return votes[voteId].passed;
    }

    function getResult(uint256 voteId) external view returns (Status status, bool passed) {
        return (votes[voteId].status, votes[voteId].passed);
    }
}
