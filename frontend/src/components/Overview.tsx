"use client";

import { useEffect, useState, type FormEvent } from "react";
import { errorMessage, getProviderJson, type DaoMember, type DaoState, type Proposal, type TreasuryTransaction } from "@/lib/provider-api";
import { sendTreasuryFunding } from "@/lib/proposal-transactions";
import { DateTime, ProposalEntries } from "./ProposalList";

export default function Overview() {
  const [dao, setDao] = useState<DaoState>();
  const [members, setMembers] = useState<DaoMember[]>([]);
  const [transactions, setTransactions] = useState<TreasuryTransaction[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [dataErrors, setDataErrors] = useState<{ members?: string; transactions?: string; proposals?: string }>({});
  const [feedback, setFeedback] = useState("");
  const [funding, setFunding] = useState(false);
  const [fundingPending, setFundingPending] = useState(false);

  async function refresh(): Promise<string | undefined> {
    setFeedback("");
    const [daoResult, membersResult, transactionsResult, proposalsResult] = await Promise.allSettled([
      getProviderJson<DaoState>("/api/student/dao"),
      getProviderJson<DaoMember[]>("/api/student/members"),
      getProviderJson<TreasuryTransaction[]>("/api/student/transactions"),
      getProviderJson<Proposal[]>("/api/student/proposals")
    ]);
    const message = <T,>(result: PromiseSettledResult<T>) =>
      result.status === "rejected" ? errorMessage(result.reason) : "";
    const errors = {
      members: message(membersResult),
      transactions: message(transactionsResult),
      proposals: message(proposalsResult)
    };
    const daoError = message(daoResult);
    if (daoResult.status === "fulfilled") {
      setDao(daoResult.value);
      setLoadError("");
    } else {
      setLoadError(daoError);
    }
    if (membersResult.status === "fulfilled") setMembers(membersResult.value);
    if (transactionsResult.status === "fulfilled") setTransactions(transactionsResult.value);
    if (proposalsResult.status === "fulfilled") setProposals(proposalsResult.value);
    setDataErrors(errors);
    setLoading(false);
    const failures = [daoError, errors.members, errors.transactions, errors.proposals].filter(Boolean);
    return failures.length ? failures.join(" ") : undefined;
  }

  useEffect(() => { void refresh(); }, []);

  async function fund(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (funding || fundingPending) return;
    const form = event.currentTarget;
    const amount = new FormData(form).get("amount");
    if (typeof amount !== "string") return;
    setFunding(true);
    setFeedback("");
    try {
      const result = await sendTreasuryFunding(amount, setFeedback);
      if (!result.confirmed) {
        setFundingPending(true);
        setFeedback(`Funding transaction ${result.hash} is still pending. Check your wallet before trying again.`);
        return;
      }
      form.reset();
      const refreshError = await refresh();
      setFeedback(refreshError
        ? `Funding confirmed, but treasury information could not be refreshed: ${refreshError}`
        : "Treasury funding confirmed.");
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setFunding(false);
    }
  }

  const recentProposals = proposals.slice(0, 3);

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">Student club</p>
          <h1>{dao?.organisation ?? "Organisation overview"}</h1>
        </div>
      </div>
      {feedback && <p className="feedback" role="status" aria-live="polite">{feedback}</p>}
      {loadError && dao && <p className="feedback" role="status">DAO information could not be refreshed: {loadError}</p>}
      {loading ? <p role="status">Loading public club information…</p> : dao ? (
        <>
          <section className="panel overview-summary" aria-labelledby="term-title">
            <div>
              <h2 id="term-title">Current academic term</h2>
              <p>{dao.year.active ? "Active" : dao.year.closed ? "Closed" : "Inactive"} · Year {dao.year.id}</p>
            </div>
            <dl className="proposal-facts">
              <div><dt>Term starts</dt><dd><DateTime value={dao.year.startsAt} /></dd></div>
              <div><dt>Term ends</dt><dd><DateTime value={dao.year.endsAt} /></dd></div>
              <div><dt>Members</dt><dd>{dao.activeMembers}</dd></div>
            </dl>
            <details className="member-list">
              <summary>View member list ({members.length})</summary>
              {dataErrors.members ? <p className="feedback" role="status">Member list unavailable: {dataErrors.members}</p> :
                members.length === 0 ? <p className="meta">There are no active members yet.</p> : (
                <ul className="review-list">
                  {members.map((member, index) => (
                    <li key={`${member.usernameHandle ?? "legacy"}-${member.joinedAt}-${index}`} className="member-row">
                      <strong>{member.usernameHandle ?? "Member (legacy handle)"}</strong>
                      <span className="meta">Joined <DateTime value={member.joinedAt} /></span>
                    </li>
                  ))}
                </ul>
              )}
            </details>
          </section>

          <section className="panel" aria-labelledby="treasury-title">
            <div className="section-heading">
              <div>
                <h2 id="treasury-title">Club treasury</h2>
                <p className="treasury-balance">{dao.treasuryBalance} ETH</p>
              </div>
              <button type="button" disabled={funding || fundingPending} onClick={() => {
                const amount = document.getElementById("fund-amount");
                amount?.focus();
                document.getElementById("fund-treasury")?.scrollIntoView({ behavior: "smooth", block: "center" });
              }}>Fund treasury</button>
            </div>
            <form id="fund-treasury" className="fund-form" onSubmit={event => void fund(event)}>
              <label htmlFor="fund-amount">Amount (ETH)</label>
              <div className="fund-controls">
                <input id="fund-amount" name="amount" type="number" min="0" step="any" required disabled={funding || fundingPending} />
                <button type="submit" disabled={funding || fundingPending}>
                  {funding ? "Sending…" : fundingPending ? "Transaction pending" : "Confirm funding"}
                </button>
              </div>
              <p className="meta">No club sign-in is needed. Connect a wallet and approve the transaction; network fees apply. Funding is recorded through the treasury contract. Ordinary direct transfers are rejected.</p>
            </form>
            <h3>Recent treasury transactions</h3>
            {dataErrors.transactions ? <p className="feedback" role="status">Treasury history unavailable: {dataErrors.transactions}</p> :
              transactions.length === 0 ? <p className="meta">No recorded funding or withdrawals yet.</p> : (
              <ul className="review-list transaction-list">
                {transactions.map(transaction => (
                  <li key={`${transaction.hash}-${transaction.index}`}>
                    <div className="review-row">
                      <strong>{transaction.direction === "funded" ? "Treasury funded" : "Treasury withdrawal"}</strong>
                      <span>{transaction.direction === "funded" ? "+" : "−"}{transaction.amount} ETH</span>
                    </div>
                    <p className="meta"><DateTime value={transaction.timestamp} /></p>
                    <details className="technical-details">
                      <summary>Transaction details</summary>
                      <p className="meta">Account <code>{transaction.account}</code></p>
                      <p className="meta">Transaction <code>{transaction.hash}</code></p>
                    </details>
                  </li>
                ))}
              </ul>
            )}
            <p className="meta">History covers contract-recorded native ETH funding and withdrawals.</p>
          </section>

          <section className="panel" aria-labelledby="recent-proposals-title">
            <div className="section-heading">
              <h2 id="recent-proposals-title">Recent proposals</h2>
              <a href="/proposals">View all proposals</a>
            </div>
            {dataErrors.proposals
              ? <p className="feedback" role="status">Proposals unavailable: {dataErrors.proposals}</p>
              : <ProposalEntries entries={recentProposals} />}
          </section>
        </>
      ) : (
        <section className="panel">
          <p>The club information could not be loaded: {loadError || "The public DAO service is unavailable."}</p>
          <button type="button" onClick={() => { setLoading(true); void refresh(); }}>Try again</button>
        </section>
      )}
    </>
  );
}
