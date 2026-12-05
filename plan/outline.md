# Requirements
## Organisational Rules
- Membership:
    - Identity: A username can be chosen by the user on join. A username must be distinct within the organisation.
    - Period: The academic year.
    - Eligibility: Anyone who is a student.
    - Joining: Any time during the academic year.
    - Leaving: Any member can leave but cannot rejoin within the same academic year.
    - Kicking: Member can propose to kick another member, and the member can only be kicked if High-risk voting passes. If the voting did not pass, the member in question cannot be proposed to be kicked again in three months.
    - Year end: Members should reverify their student status and join again.
- Voting:
    - Only members can vote.
    - All members have same voting weight in both voting methods.
    - Allowed voting choices are yes, no, and abstain. Quorum counts abstentions.
    - Voting percentage only counts yes/no votes.
    - If quorum is not met, voting can be extended once for 2 days. Votes in the original period is still valid. If the quorum is still not met, the vote is considered as not passed.
    - Low-risk vote:
        - 10% quorum and >= 30% to pass.
        - 3 days voting period.
    - Regular vote:
        - 30% quorum and >= 50% to pass.
        - 3 days voting period.
    - High-risk vote:
        - 50% quorum and >= 2/3 to pass.
        - 7 days voting period.
## Functional Requirements
- Organisational Rules
    - Verify student status with identity provider.
    - Enforce organisational rules with blockchain.
- General Information
    - Show member information: Verification status, active proposals participation history.
    - Show club information: Voting deadlines, treasury balance, recent decisions, and other relevant information.
    - When referring to a person in the app, show his/her chosen username.
- Proposal Suggestion
    - A member can propose an activity / project by uploading a proposal document file, budget, timeline, and people in charge of the proposal.
        - The timeline can be specified in mulitple phases; A description (in text), deadline, and budget is provided for each phase.
    - The proposal can be voted on whether to be executed, using a regular vote.
    - If the proposal is approved, the assigned personnel can withdraw money from club account up to the specified budget of each phase.
    - After the deadline of each phase, a low-risk vote is used to approve each of the subsequent phases. If a phase did not pass, the proposal is dropped and all subsequent phases are invalidated.

## Implementation Requirements
Use smart contracts, a third party identity provider service, IPFS file store, and a Web UI to implement the application. Optionally, add a backend server to provide convenience services, but the application should work without the backend service. The setup should be able to be hosted locally for development and demonstration purposes.
### On-chain
- Use Ethereum smart contracts.
### Student Identity Verification
- Implement a third party identity provider to verify the user's student identity.
    - This provider should be implemented using a manual approval flow, where a human user manually approves / rejects a verification.
    - This provider is assumed to be trusted.
- Use a wallet-bound, signed attestation flow for identity verification.
### File Store
- Implement IPFS with pinning using existing free and open source software.
### Frontend
- A web GUI frontend for the user interact with the application.
- Use a static-only React + Typescript frontend.

# Output Formats
- Add appropriate diagrams for architecture and workflows.
- Define on-chain and off-chain boundaries clearly.
- Separate quarto documents (`.qmd`) for each topic:
    - Design Specification: Outlines the purpose, features, components, workflows of the application. State the on-chain / off-chain boundaries clearly.
    - Design Justification: Explain design choices made in the design of this application. Consider decisions that makes tradeoffs in decentralization, privacy and fairness, and security considerations where someone may breach rules of the application. Explain how the application prevents / mitigates these issues.
    - Implementation Specification: The software and interfaces of each application. Design modules and their interfaces (API / function calls), and specify how they interact with each other.
    - Organisation Rules: Outline the rules of the organisation. Indicate which rules are governed by contract rules.
