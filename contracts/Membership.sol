// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {AcademicYearRegistry} from "./AcademicYearRegistry.sol";
import {IdentityRegistry} from "./IdentityRegistry.sol";

contract Membership is Ownable {
    enum Status { None, Active, Left, Removed }

    struct MembershipRecord {
        Status status;
        uint64 joinedAt;
        uint64 leftAt;
        bytes32 usernameHandle;
        uint256 subjectCommitment;
    }

    AcademicYearRegistry public immutable yearRegistry;
    IdentityRegistry public immutable identity;
    address public voting;

    mapping(uint256 => address[]) public memberArrays;
    mapping(uint256 => mapping(address => uint256)) private memberIndex;
    mapping(address => mapping(uint256 => MembershipRecord)) private memberships;
    mapping(uint256 => mapping(bytes32 => address)) private handles;
    mapping(address => mapping(uint256 => uint64)) private kickCooldownUntilMap;

    event Joined(address indexed wallet, uint256 indexed yearId, bytes32 usernameHandle);
    event Left(address indexed wallet, uint256 indexed yearId);
    event MemberRemoved(address indexed wallet, uint256 indexed yearId);
    event KickCooldownRecorded(address indexed wallet, uint256 indexed yearId, uint64 until);

    constructor(address owner, AcademicYearRegistry yearRegistry_, IdentityRegistry identity_) Ownable(owner) {
        yearRegistry = yearRegistry_;
        identity = identity_;
    }

    function setVoting(address voting_) external onlyOwner {
        voting = voting_;
    }

    function join(
        IdentityRegistry.Attestation calldata attestation,
        bytes calldata signature,
        bytes32 usernameHandle
    ) external {
        uint256 yearId = yearRegistry.currentYear();
        require(usernameHandle != bytes32(0), "Invalid handle");
        require(attestation.wallet == msg.sender, "Wrong wallet");
        require(attestation.academicYear == yearId, "Wrong year");
        require(identity.verifyAttestation(attestation, signature, block.chainid, yearId), "Invalid attestation");
        MembershipRecord storage record = memberships[msg.sender][yearId];
        require(record.status == Status.None, "Already joined or departed");
        require(handles[yearId][usernameHandle] == address(0), "Handle taken");

        identity.consumeNonce(attestation.issuer, attestation.nonce);
        record.status = Status.Active;
        record.joinedAt = uint64(block.timestamp);
        record.usernameHandle = usernameHandle;
        record.subjectCommitment = attestation.subjectCommitment;
        handles[yearId][usernameHandle] = msg.sender;
        memberIndex[yearId][msg.sender] = memberArrays[yearId].length;
        memberArrays[yearId].push(msg.sender);
        emit Joined(msg.sender, yearId, usernameHandle);
    }

    function leave() external {
        uint256 yearId = yearRegistry.currentYear();
        MembershipRecord storage record = memberships[msg.sender][yearId];
        require(record.status == Status.Active, "Not member");
        record.status = Status.Left;
        record.leftAt = uint64(block.timestamp);
        emit Left(msg.sender, yearId);
    }

    function removeMember(address wallet, uint256 voteId, uint256 yearId) external {
        require(msg.sender == voting, "Only voting");
        MembershipRecord storage record = memberships[wallet][yearId];
        require(record.status == Status.Active, "Not member");
        record.status = Status.Removed;
        record.leftAt = uint64(block.timestamp);
        emit MemberRemoved(wallet, voteId);
    }

    function isMember(address wallet, uint256 yearId) external view returns (bool) {
        return memberships[wallet][yearId].status == Status.Active;
    }

    function getMembership(address wallet, uint256 yearId) external view returns (
        Status status,
        uint64 joinedAt,
        uint64 leftAt,
        bytes32 usernameHandle
    ) {
        MembershipRecord storage record = memberships[wallet][yearId];
        return (record.status, record.joinedAt, record.leftAt, record.usernameHandle);
    }

    function usernameTaken(uint256 yearId, bytes32 handle) external view returns (bool) {
        return handles[yearId][handle] != address(0);
    }

    function snapshotMembers(uint256 yearId) external view returns (address[] memory) {
        uint256 activeCount;
        for (uint256 i = 0; i < memberArrays[yearId].length; ++i) {
            if (memberships[memberArrays[yearId][i]][yearId].status == Status.Active) ++activeCount;
        }
        address[] memory snapshot = new address[](activeCount);
        uint256 j;
        for (uint256 i = 0; i < memberArrays[yearId].length; ++i) {
            address wallet = memberArrays[yearId][i];
            if (memberships[wallet][yearId].status == Status.Active) snapshot[j++] = wallet;
        }
        return snapshot;
    }

    function activeMemberCount(uint256 yearId) external view returns (uint256) {
        uint256 activeCount;
        for (uint256 i = 0; i < memberArrays[yearId].length; ++i) {
            if (memberships[memberArrays[yearId][i]][yearId].status == Status.Active) ++activeCount;
        }
        return activeCount;
    }

    function memberCount(uint256 yearId) external view returns (uint256) {
        return memberArrays[yearId].length;
    }

    function snapshotCommitments(uint256 yearId) external view returns (uint256[] memory) {
        uint256 activeCount;
        for (uint256 i = 0; i < memberArrays[yearId].length; ++i) {
            if (memberships[memberArrays[yearId][i]][yearId].status == Status.Active) ++activeCount;
        }
        uint256[] memory snapshot = new uint256[](activeCount);
        uint256 j;
        for (uint256 i = 0; i < memberArrays[yearId].length; ++i) {
            address wallet = memberArrays[yearId][i];
            if (memberships[wallet][yearId].status == Status.Active) {
                snapshot[j++] = memberships[wallet][yearId].subjectCommitment;
            }
        }
        return snapshot;
    }

    function kickCooldown(address wallet, uint256 yearId) external view returns (uint64) {
        return kickCooldownUntilMap[wallet][yearId];
    }

    function recordFailedKick(address wallet, uint256 yearId) external {
        require(msg.sender == voting, "Only voting");
        kickCooldownUntilMap[wallet][yearId] = uint64(block.timestamp + 90 days);
        emit KickCooldownRecorded(wallet, yearId, kickCooldownUntilMap[wallet][yearId]);
    }
}
