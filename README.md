# Overview
*Student Club DAO* is a distributed application (DApp) for operating a student-club decentralized autonomous organization (DAO) using smart contracts.

In an ideal student club, any student can join the club as long as the student's student identity is verified by the school, and can participate in club affairs according to the rules of the club. In this application, the verifier role of the school is modeled with an *identity provider* while the rules of a student club are modeled with *smart contracts*. Students verify their student identity with the school to obtain an *attestation*, then joins the club DAO using it. Once in the club, students participate in running the club by submitting and carrying proposals, which are funded by the club. Funding and member removal decisions are approved by voting among members, according to rules implemented in verifiable smart contract code. This approach enables the student club to be run more fairly and democratically than traditional governance methods.

# Features
- Web-based UI: Allows students to participate in the student club DAO without fully knowing the implementation of smart contracts.
- Real-life identity verification: Users who are allowed to join the DAO are verified to be students by having an identity provider to verify the user's identity.
- Semi-anonymous participation: Users can go by handle chosen by themselves within the DAO without needing to reveal his/her real life identity, although the wallet address will be revealed.
- Proposal-driven operation: Operation of the club is driven by community-proposed proposals, allowing all members to have a chance to participate in the club.
- Rich media store: Proposal content is not constrained by on-chain storage capacity thanks to the use of IPFS file store, allowing members to elaborate their proposal ideas.
- ZKP-based anonymous voting: Votes cannot be retraced to their voters based on chain data while preventing double voting.
- Comprehensive voting rules: Time limits and other voting rules allow the DAO to progress without full participation.
- Community-driven membership: Unpopular members can be kicked by the community, allowing the community to self-maintain.
- Smart contract enforced funding: Funding can only be withdrawn according to the rules, and all transactions are apparently visible.

# Demo
From a clone of the repository, install Node.js 22.13 or newer and npm and Docker Compose. From the repository root, run:

```sh
npm run demo
```

The launcher installs npm dependencies if needed, starts or reuses a local Hardhat chain on chain ID `31337`, resets that chain, deploys the contracts, starts or reuses local IPFS, and launches the identity provider and frontend. It prints the temporary reviewer password and service URLs. Open the student portal at `http://127.0.0.1:4173/`; the reviewer portal is at `http://127.0.0.1:3000/reviewer`.

The demo seeds Alice and Bob as members of the Web3 Club and Guest as a non-member, each with a disposable wallet containing 100 ETH. Configure a browser wallet such as MetaMask to use the Hardhat Local network (RPC `http://127.0.0.1:8545`, chain ID `31337`, currency `ETH`) and import a seeded account using the private key exposed at `http://127.0.0.1:4174/demo-accounts.json` while the launcher is running. Keep that endpoint local and never use these keys outside the demo chain.

**Warning:** `npm run demo` resets the chain at the configured local RPC endpoint. Do not point it at a node containing data you need to keep. Press `Ctrl+C` to stop services started by the launcher.

# Architecture
![Component Diagram](./mermaid-diagram-2026-12-05-230543.png)

Components:

- Blockchain:
    - Ethereum JSON-RPC: Gateway to interact with smart contracts
    - Smart Contracts: Solidity smart contracts that encodes current DAO rules
- Blockchain network: Ethereum blockchain network with deployed Solidity smart contracts. In demo, a hardhat local chain is used.
- Backend: This component has two roles:
    - Identity Provider and reviewer portal: Provides a portal for identity reviewers to review student identity. If the verification request is approved, signs an attestation to let the user join the DAO.
    - Blockchain Helper: Provides information on the blockchain to the user to make user experience more responsive. This is used for user convenience, that is the user can interact with the chain directly without dependence on the backend server.
- IPFS API and gateway: InterPlanetary File System for storing proposal documents.
- Student Frontend: Serves the web UI to the user, implemented with Next.js + React + Typescript.
