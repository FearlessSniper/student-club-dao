// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

contract IdentityRegistry is EIP712, Ownable {
    struct Attestation {
        address wallet;
        bytes32 organisation;
        uint256 academicYear;
        uint256 subjectCommitment;
        uint256 nonce;
        uint64 issuedAt;
        uint64 expiresAt;
        address issuer;
        uint16 schemaVersion;
    }

    bytes32 public constant ATTESTATION_TYPEHASH = keccak256(
        "Attestation(address wallet,bytes32 organisation,uint256 academicYear,uint256 subjectCommitment,uint256 nonce,uint64 issuedAt,uint64 expiresAt,address issuer,uint16 schemaVersion)"
    );

    string public organisationName;
    bytes32 public organisation;
    mapping(address => bool) public activeIssuers;
    mapping(address => mapping(uint256 => bool)) public consumed;
    address public membershipConsumer;

    event IssuerRegistered(address indexed issuer);
    event IssuerRevoked(address indexed issuer);
    event AttestationNonceConsumed(address indexed issuer, uint256 indexed nonce);

    constructor(address owner, string memory organisationName_) EIP712("StudentClubDAO", "1") Ownable(owner) {
        organisationName = organisationName_;
        organisation = keccak256(bytes(organisationName_));
    }

    function registerIssuer(address issuer) external onlyOwner {
        require(issuer != address(0), "Invalid issuer");
        activeIssuers[issuer] = true;
        emit IssuerRegistered(issuer);
    }

    function revokeIssuer(address issuer) external onlyOwner {
        activeIssuers[issuer] = false;
        emit IssuerRevoked(issuer);
    }

    function setMembershipConsumer(address membershipConsumer_) external onlyOwner {
        membershipConsumer = membershipConsumer_;
    }

    function isIssuerActive(address issuer) external view returns (bool) {
        return activeIssuers[issuer];
    }

    function usedNonce(address issuer, uint256 nonce) external view returns (bool) {
        return consumed[issuer][nonce];
    }

    function verifyAttestation(
        Attestation calldata attestation,
        bytes calldata signature,
        uint256 chainId,
        uint256 walletYear
    ) external view returns (bool) {
        if (block.timestamp < attestation.issuedAt || block.timestamp > attestation.expiresAt) return false;
        if (attestation.organisation != organisation) return false;
        if (attestation.academicYear != walletYear) return false;
        if (attestation.subjectCommitment == 0) return false;
        if (!activeIssuers[attestation.issuer]) return false;
        if (consumed[attestation.issuer][attestation.nonce]) return false;

        bytes32 structHash = keccak256(abi.encode(
            ATTESTATION_TYPEHASH,
            attestation.wallet,
            attestation.organisation,
            attestation.academicYear,
            attestation.subjectCommitment,
            attestation.nonce,
            attestation.issuedAt,
            attestation.expiresAt,
            attestation.issuer,
            attestation.schemaVersion
        ));
        bytes32 digest = _hashTypedDataV4(structHash);
        return chainId == block.chainid && ECDSA.recover(digest, signature) == attestation.issuer;
    }

    function consumeNonce(address issuer, uint256 nonce) external {
        require(msg.sender == membershipConsumer, "Only membership");
        require(consumed[issuer][nonce] == false, "Nonce used");
        require(activeIssuers[issuer], "Inactive issuer");
        consumed[issuer][nonce] = true;
        emit AttestationNonceConsumed(issuer, nonce);
    }
}
